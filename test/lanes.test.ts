import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  agentDeviceEnvironment,
  agentDeviceStateDirectory,
  createAgentDeviceStateDirectory,
  explicitLaneDevice,
  holdersOtherThan,
  laneKindFor,
  lanePoolCandidates,
  laneStopRefusal,
  iosLaneCandidates,
  pickLaneDevice,
  removeAgentDeviceStateDirectory,
  laneAgentDeviceStateDirectory,
  agentDeviceStateRoots,
  occupiesSlot,
  stockPoolMembers,
} from "../src/lanes";
import { DEFAULT_PROJECT } from "../src/config";
import { nativeIdentifierFor } from "../src/native";

const me = { agent: "claude", sessionId: "me" };
const other = { agent: "claude", sessionId: "other" };

function pick(
  devices: Array<{ id: string; state: string }>,
  holders: Record<string, Array<typeof me>> = {},
  lanes: string[] = [],
  unhealthy: string[] = [],
) {
  return pickLaneDevice(
    devices.map((device) => ({ ...device, name: device.id })),
    me,
    (deviceId) => holders[deviceId] || [],
    (deviceId) => lanes.includes(deviceId),
    (deviceId) => unhealthy.includes(deviceId),
  )?.id;
}

describe("lane device selection", () => {
  test("never takes a booted device nobody claims", () => {
    expect(pick([{ id: "a", state: "Booted" }])).toBeUndefined();
  });

  test("takes a shut-down device nobody claims", () => {
    expect(pick([{ id: "a", state: "Booted" }, { id: "b", state: "Shutdown" }])).toBe("b");
  });

  test("skips devices another session claims", () => {
    expect(pick([{ id: "a", state: "Shutdown" }, { id: "b", state: "Shutdown" }], { a: [other] })).toBe(
      "b",
    );
  });

  test("prefers a booted device the caller already claims", () => {
    expect(pick([{ id: "a", state: "Shutdown" }, { id: "b", state: "Booted" }], { b: [me] })).toBe("b");
  });

  test("refuses a device the caller shares with another session", () => {
    expect(pick([{ id: "a", state: "Booted" }], { a: [me, other] })).toBeUndefined();
  });

  test("skips devices already in a lane", () => {
    expect(pick([{ id: "a", state: "Booted" }], { a: [me] }, ["a"])).toBeUndefined();
  });

  test("skips devices that failed their health check", () => {
    expect(pick([{ id: "a", state: "Shutdown" }, { id: "b", state: "Shutdown" }], {}, [], ["a"])).toBe("b");
    expect(pick([{ id: "a", state: "Booted" }], { a: [me] }, [], ["a"])).toBeUndefined();
  });

  test("offers iPhones only, newest runtime first", () => {
    const ordered = iosLaneCandidates([
      { id: "1", name: "iPhone 16", state: "Shutdown", runtime: "iOS 18 6" },
      { id: "2", name: "iPad Pro", state: "Shutdown", runtime: "iOS 26 1" },
      { id: "3", name: "iPhone 17", state: "Shutdown", runtime: "iOS 26 1" },
      { id: "4", name: "iPhone 17", state: "Shutdown", runtime: "iOS 26 0" },
    ]);
    expect(ordered.map((device) => device.id)).toEqual(["3", "4", "1"]);
  });
});

const lanes = {
  iosSimulators: ["iPhone 17 (simfleet 1)", "iPhone 17 (simfleet 2)"],
  iosStockSimulators: ["iPhone 17 (simfleet stock 1)"],
  iosTabletSimulators: ["iPad Air 11 (simfleet stock 1)"],
  androidAvds: ["Pixel_API_36_Play", "Pixel_API_34_arm64"],
  androidStockAvds: ["Pixel_API_36_Play_Stock"],
  androidTabletAvds: ["Pixel_Tablet_API_36_Stock"],
};

function device(name: string, state = "Shutdown", runtime = "iOS 26 1") {
  return { id: name.replace(/\W+/g, "-"), name, state, runtime };
}

const simulators = [
  device("iPhone 17 (simfleet 2)"),
  device("iPhone 17 (simfleet 1)"),
  device("iPhone 17 Pro"),
  device("iPhone 17 (simfleet stock 1)"),
  device("iPad Air 11 (simfleet stock 1)"),
];
const emulators = [
  device("Pixel_API_34_arm64"),
  device("Pixel_API_36_Play"),
  device("Pixel_API_36_Play_simfleet_1"),
  device("Pixel_API_36_Play_Stock"),
  device("Pixel_Tablet_API_36_Stock"),
];
const names = (devices: Array<{ name: string }>) => devices.map((candidate) => candidate.name);

describe("lane pools", () => {
  test("hold only the configured devices, in the configured order", () => {
    expect(names(lanePoolCandidates(simulators, lanes, "ios", "slim"))).toEqual([
      "iPhone 17 (simfleet 1)",
      "iPhone 17 (simfleet 2)",
    ]);
    expect(names(lanePoolCandidates(emulators, lanes, "android", "slim"))).toEqual([
      "Pixel_API_36_Play",
      "Pixel_API_34_arm64",
    ]);
  });

  test("keep stock and tablet devices in their own pools", () => {
    expect(names(lanePoolCandidates(simulators, lanes, "ios", "stock"))).toEqual([
      "iPhone 17 (simfleet stock 1)",
    ]);
    expect(names(lanePoolCandidates(simulators, lanes, "ios", "tablet"))).toEqual([
      "iPad Air 11 (simfleet stock 1)",
    ]);
    expect(names(lanePoolCandidates(emulators, lanes, "android", "tablet"))).toEqual([
      "Pixel_Tablet_API_36_Stock",
    ]);
  });

  test("tablet lanes are stock lanes", () => {
    expect(laneKindFor({ tablet: true })).toBe("tablet");
    expect(laneKindFor({ stock: true })).toBe("stock");
    expect(laneKindFor({})).toBe("slim");
    expect(stockPoolMembers(lanes).has("iPad Air 11 (simfleet stock 1)")).toBe(true);
    expect(stockPoolMembers(lanes).has("Pixel_API_36_Play")).toBe(false);
  });

  test("a full pool yields no device instead of a new one", () => {
    const pool = lanePoolCandidates(simulators, lanes, "ios", "slim");
    const picked = pickLaneDevice(
      pool,
      me,
      () => [other],
      () => false,
    );
    expect(picked).toBeNull();
  });

  test("without a list, slim lanes discover devices outside the other pools", () => {
    const { iosSimulators, androidAvds, ...unlisted } = lanes;
    expect(names(lanePoolCandidates(simulators, unlisted, "ios", "slim"))).toEqual([
      "iPhone 17 (simfleet 1)",
      "iPhone 17 (simfleet 2)",
      "iPhone 17 Pro",
    ]);
    expect(names(lanePoolCandidates(emulators, unlisted, "android", "slim"))).toEqual([
      "Pixel_API_34_arm64",
      "Pixel_API_36_Play",
      "Pixel_API_36_Play_simfleet_1",
    ]);
  });

  test("stock and tablet lanes need their list", () => {
    expect(() => lanePoolCandidates(simulators, undefined, "ios", "tablet")).toThrow(
      "lanes.iosTabletSimulators",
    );
    expect(() => lanePoolCandidates(emulators, {}, "android", "stock")).toThrow(
      "lanes.androidStockAvds",
    );
  });

  test("an explicit device must be in the lane's pool", () => {
    const pool = lanePoolCandidates(simulators, lanes, "ios", "slim");
    expect(explicitLaneDevice(simulators, pool, lanes, "ios", "slim", "iPhone 17 (simfleet 2)").name).toBe(
      "iPhone 17 (simfleet 2)",
    );
    expect(() => explicitLaneDevice(simulators, pool, lanes, "ios", "slim", "iPhone 17 Pro")).toThrow(
      "is not in lanes.iosSimulators",
    );
    expect(() =>
      explicitLaneDevice(simulators, pool, lanes, "ios", "slim", "iPad Air 11 (simfleet stock 1)"),
    ).toThrow("run simfleet lane up ios with --tablet");
  });
});

describe("device access", () => {
  test("refuses a device another session holds", () => {
    expect(holdersOtherThan([other], me)).toEqual([other]);
    expect(holdersOtherThan([other], null)).toEqual([other]);
  });

  test("lets the holder drive its own device", () => {
    expect(holdersOtherThan([me], me)).toEqual([]);
    expect(holdersOtherThan([], me)).toEqual([]);
  });
});

describe("lane stop", () => {
  test("refuses a caller without an agent session identity", () => {
    expect(laneStopRefusal("lane-1", me, null, true)).toContain("identity");
    expect(laneStopRefusal("lane-1", undefined, null, false)).toContain("identity");
  });

  test("refuses another session while the owner holds its lease", () => {
    expect(laneStopRefusal("lane-1", other, me, true)).toBe("Lane lane-1 belongs to claude:other");
    expect(laneStopRefusal("lane-1", other, me, false)).toBeNull();
    expect(laneStopRefusal("lane-1", me, me, true)).toBeNull();
  });

  test("lets the dashboard operator stop any lane", () => {
    expect(laneStopRefusal("lane-1", other, null, true, true)).toBeNull();
  });
});

describe("lane slots", () => {
  const myTester = { agent: "claude", sessionId: "me/tester" };
  const slot = (owner: typeof me | null, worktreePath = "/work/feature") =>
    ({ worktreePath, platform: "ios" as const, owner });
  const lane = (owner?: typeof me, platform?: "ios" | "android") =>
    ({ worktreePath: "/work/feature", platform, owner });

  test("give a session and each of its subagents their own lane in one worktree", () => {
    expect(occupiesSlot(lane(me), slot(myTester))).toBe(false);
    expect(occupiesSlot(lane(me), slot(other))).toBe(false);
    expect(occupiesSlot(lane(me), slot(me))).toBe(true);
  });

  test("keep a worktree to one lane per platform when an owner is unknown", () => {
    expect(occupiesSlot(lane(undefined), slot(me))).toBe(true);
    expect(occupiesSlot(lane(me), slot(null))).toBe(true);
    expect(occupiesSlot(lane(me), slot(me, "/work/other"))).toBe(false);
    expect(occupiesSlot(lane(me, "android"), slot(me))).toBe(false);
    expect(occupiesSlot(lane(me, undefined), slot(me))).toBe(true);
  });

  test("let a session stop its subagent's lane, never the reverse", () => {
    expect(laneStopRefusal("lane-1", myTester, me, true)).toBeNull();
    expect(laneStopRefusal("lane-1", me, myTester, true)).toBe("Lane lane-1 belongs to claude:me");
  });
});

describe("lane app id", () => {
  test("is the bundle identifier on iOS and the Android package on Android", () => {
    expect(nativeIdentifierFor(DEFAULT_PROJECT, "ios", "release")).toBe("com.example.fixture");
    expect(nativeIdentifierFor(DEFAULT_PROJECT, "android", "release")).toBe("com.example.fixture.android");
  });
});

describe("agent-device environment", () => {
  test("pins agent-device to the lane's simulator by UDID", () => {
    expect(agentDeviceEnvironment("/state/lane-1", "ios", "UDID-1", null)).toEqual({
      AGENT_DEVICE_STATE_DIR: "/state/lane-1",
      AGENT_DEVICE_PLATFORM: "ios",
      AGENT_DEVICE_UDID: "UDID-1",
    });
  });

  test("pins agent-device to the lane's emulator by serial, never by AVD name", () => {
    expect(agentDeviceEnvironment("/state/lane-2", "android", "Pixel_API_36_Play", "emulator-5554")).toEqual(
      {
        AGENT_DEVICE_STATE_DIR: "/state/lane-2",
        AGENT_DEVICE_PLATFORM: "android",
        AGENT_DEVICE_SERIAL: "emulator-5554",
      },
    );
  });
});

describe("agent-device state directory", () => {
  test("is created per lane under the fleet state directory and removed with the lane", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-lanes-"));
    const directory = createAgentDeviceStateDirectory(
      laneAgentDeviceStateDirectory({ id: "main-ABCDEF12-x1" }, stateRoot),
    );
    expect(directory).toBe(agentDeviceStateDirectory(stateRoot, "main-ABCDEF12-x1"));
    expect(directory.startsWith(stateRoot)).toBe(true);
    fs.writeFileSync(path.join(directory, "session.json"), "{}");
    removeAgentDeviceStateDirectory(directory);
    expect(fs.existsSync(directory)).toBe(false);
    expect(fs.existsSync(stateRoot)).toBe(true);
  });

  test("stays where a lane recorded it, so a lane from an older state folder keeps its daemon", () => {
    const stateRoot = "/state/simfleet";
    const legacyDirectory = "/state/legacy Sim Fleet/agent-device/old-lane";

    expect(
      laneAgentDeviceStateDirectory({ id: "old-lane", agentDeviceStateDir: legacyDirectory }, stateRoot),
    ).toBe(legacyDirectory);
    expect(laneAgentDeviceStateDirectory({ id: "new-lane" }, stateRoot)).toBe(
      "/state/simfleet/agent-device/new-lane",
    );
  });

  test("lists the default root, each migrated root and every root a live lane records, once each", () => {
    expect(
      agentDeviceStateRoots(
        [
          { id: "new-lane" },
          { id: "old-lane", agentDeviceStateDir: "/state/legacy Sim Fleet/agent-device/old-lane" },
          { id: "other-old-lane", agentDeviceStateDir: "/state/legacy Sim Fleet/agent-device/other-old-lane" },
        ],
        "/state/simfleet",
        ["/state/legacy Sim Fleet", "/state/older Sim Fleet"],
      ),
    ).toEqual([
      "/state/simfleet/agent-device",
      "/state/legacy Sim Fleet/agent-device",
      "/state/older Sim Fleet/agent-device",
    ]);
  });
});

import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveOwnedLaneDevice } from "../../src/lane-device-connection";

const cwd = "/work/app";
const caller = { agent: "codex", sessionId: "work" };
const lane = {
  id: "lane-1",
  worktreePath: cwd,
  owner: caller,
  platform: "ios",
  mode: "debug",
  processRunning: true,
  simulatorUdid: "9215283A-21AA-43DD-8803-7070E0D1C8FD",
};

function binding(stateDirectory: string) {
  return {
    laneId: lane.id,
    platform: lane.platform,
    deviceId: lane.simulatorUdid,
    agentDeviceStateDir: stateDirectory,
    agentDeviceEnv: {
      AGENT_DEVICE_STATE_DIR: stateDirectory,
      AGENT_DEVICE_PLATFORM: lane.platform,
      AGENT_DEVICE_UDID: lane.simulatorUdid,
    },
  };
}

function read(lanes: unknown[], connection?: unknown) {
  return async (endpoint: string) => {
    if (endpoint === "/api/v1/lanes") return { lanes };
    expect(endpoint).toBe("/api/v1/lanes/lane-1/env");
    expect(connection).toBeDefined();
    return connection;
  };
}

test("only exact owners of active lanes in the current worktree can resolve a device", async () => {
  const lanes = [
    { ...lane, worktreePath: `${cwd}-other` },
    { ...lane, owner: { ...caller, sessionId: `${caller.sessionId}/child` } },
    { ...lane, owner: undefined },
    { ...lane, processRunning: false },
  ];
  await expect(resolveOwnedLaneDevice("ios", cwd, caller, "/support", read(lanes))).rejects.toThrow("found 0");
});

test("rejects ambiguous lanes before looking up the device", async () => {
  await expect(resolveOwnedLaneDevice("ios", cwd, caller, "/support", read([lane, lane]))).rejects.toThrow("found 2");
});

test("rejects a lane id shared with a foreign lane", async () => {
  const foreignLane = { ...lane, owner: { ...caller, sessionId: "foreign" } };
  await expect(resolveOwnedLaneDevice("ios", cwd, caller, "/support", read([lane, foreignLane])))
    .rejects.toThrow("Ambiguous simfleet lane id");
});

test("rejects a different device returned by lane env", async () => {
  const connection = binding("/state/agent-device/lane-1");
  await expect(resolveOwnedLaneDevice("ios", cwd, caller, "/support", read([lane], {
    ...connection,
    deviceId: "20E97877-89BA-43FF-877B-BC7E4FA24DCA",
  }))).rejects.toThrow("does not match");
});

test("requires an Android emulator serial in both the binding and device pin", async () => {
  const androidLane = { ...lane, platform: "android", simulatorUdid: "Pixel_API_36" };
  const stateDirectory = "/state/agent-device/lane-1";
  await expect(resolveOwnedLaneDevice("android", cwd, caller, "/support", read([androidLane], {
    ...binding(stateDirectory),
    platform: "android",
    deviceId: androidLane.simulatorUdid,
    serial: "emulator-5554",
    agentDeviceEnv: {
      AGENT_DEVICE_STATE_DIR: stateDirectory,
      AGENT_DEVICE_PLATFORM: "android",
      AGENT_DEVICE_SERIAL: "emulator-5556",
    },
  }))).rejects.toThrow("no valid android device target");
});

test("returns the owned device with its canonical state directory and rejects an aliased lane", async () => {
  const applicationSupport = mkdtempSync(path.join(realpathSync(os.tmpdir()), "simfleet-lane-device-"));
  try {
    const stateDirectory = path.join(applicationSupport, "Fleet", "agent-device", lane.id);
    mkdirSync(stateDirectory, { recursive: true });
    expect(await resolveOwnedLaneDevice("ios", cwd, caller, applicationSupport, read([lane], binding(stateDirectory)))).toEqual({
      laneId: lane.id,
      target: lane.simulatorUdid,
      stateDirectory: realpathSync(stateDirectory),
    });

    const otherLane = { ...lane, id: "lane-2" };
    const alias = path.join(path.dirname(stateDirectory), otherLane.id);
    symlinkSync(stateDirectory, alias);
    await expect(resolveOwnedLaneDevice("ios", cwd, caller, applicationSupport, async (endpoint) =>
      endpoint === "/api/v1/lanes" ? { lanes: [otherLane] } : { ...binding(alias), laneId: otherLane.id },
    )).rejects.toThrow("Invalid lane agent-device state directory");

    const fleetAlias = path.join(applicationSupport, "Fleet alias");
    symlinkSync(path.join(applicationSupport, "Fleet"), fleetAlias);
    const aliasedDirectory = path.join(fleetAlias, "agent-device", lane.id);
    await expect(resolveOwnedLaneDevice("ios", cwd, caller, applicationSupport, read([lane], binding(aliasedDirectory))))
      .rejects.toThrow("Invalid lane agent-device state directory");
  } finally {
    rmSync(applicationSupport, { recursive: true, force: true });
  }
});

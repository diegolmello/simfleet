import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MIGRATED_MARKER,
  mergeLegacyState,
  migrateLegacyStateDirectory,
} from "../src/state-migration";
import { readStateFile, type FleetSession, type FleetState } from "../src/state";

const temporaryDirectories: string[] = [];

function temporaryDirectory(name: string): string {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-migration-"));
  temporaryDirectories.push(parent);
  const directory = path.join(parent, name);
  fs.mkdirSync(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const projectRoot = "/work/Rocket.Chat.ReactNative";
const now = new Date("2026-12-11T12:00:00.000Z");

function lane(id: string, extra: Partial<FleetSession> = {}): FleetSession {
  return {
    id,
    platform: "ios",
    branch: "develop",
    worktreePath: `${projectRoot}-${id}`,
    simulatorUdid: `UDID-${id}`,
    environment: "development",
    mode: "debug",
    bundleId: "chat.rocket.ios",
    port: 8100,
    metroPid: 4242,
    logPath: `/legacy/logs/${id}.log`,
    startedAt: "2026-12-11T10:00:00.000Z",
    ...extra,
  };
}

function legacyState(): Omit<FleetState, "version"> & { version: 1 } {
  return {
    version: 1,
    sessions: [lane("live-one"), lane("live-two", { port: 8101 })],
    attachments: [
      {
        deviceId: "UDID-live-one",
        platform: "ios",
        agent: "claude",
        sessionId: "agent-session",
        source: "claim",
        firstSeenAt: "2026-12-11T10:00:00.000Z",
        lastSeenAt: "2026-12-11T11:00:00.000Z",
      },
    ],
    slimOptOuts: [{ deviceId: "STOCK", platform: "ios", since: "2026-12-01T00:00:00.000Z" }],
    fleetBoots: [{ deviceId: "UDID-live-one", platform: "ios", bootedAt: "2026-12-11T10:00:00.000Z" }],
    unhealthyDevices: [
      { deviceId: "BROKEN", platform: "android", causes: ["adb offline"], since: "2026-12-10T00:00:00.000Z" },
    ],
    endedLanes: [{ id: "ended-old", reason: "stopped", endedAt: "2026-12-10T00:00:00.000Z" }],
  };
}

describe("mergeLegacyState", () => {
  test("keeps every live lane, claim and device mark, and points lanes at their old agent-device folder", () => {
    const source = { directory: "/legacy", projectRoot, projectName: "rocket-chat-reactnative" };

    const merged = mergeLegacyState(
      { version: 2, sessions: [] },
      { ...legacyState(), version: 2 },
      source,
      now,
    );

    expect(merged.sessions.map(({ id, projectRoot, agentDeviceStateDir, logPath }) => ({
      id,
      projectRoot,
      agentDeviceStateDir,
      logPath,
    }))).toEqual([
      {
        id: "live-one",
        projectRoot,
        agentDeviceStateDir: "/legacy/agent-device/live-one",
        logPath: "/legacy/logs/live-one.log",
      },
      {
        id: "live-two",
        projectRoot,
        agentDeviceStateDir: "/legacy/agent-device/live-two",
        logPath: "/legacy/logs/live-two.log",
      },
    ]);
    expect(merged.attachments).toEqual(legacyState().attachments);
    expect(merged.slimOptOuts).toEqual(legacyState().slimOptOuts);
    expect(merged.fleetBoots).toEqual(legacyState().fleetBoots);
    expect(merged.unhealthyDevices).toEqual(legacyState().unhealthyDevices);
    expect(merged.endedLanes).toEqual(legacyState().endedLanes);
    expect(merged.projects).toEqual([
      { root: projectRoot, name: "rocket-chat-reactnative", registeredAt: now.toISOString() },
    ]);
    expect(merged.migrations).toEqual([
      { from: "/legacy", projectRoot, at: now.toISOString(), sessions: ["live-one", "live-two"] },
    ]);
  });

  test("keeps what the new state already holds and the newer of two entries for one device", () => {
    const current: FleetState = {
      version: 2,
      sessions: [lane("live-one", { port: 8150, projectRoot: "/work/Rocket.Chat.One" })],
      fleetBoots: [{ deviceId: "UDID-live-one", platform: "ios", bootedAt: "2026-12-11T11:30:00.000Z" }],
      slimOptOuts: [{ deviceId: "STOCK", platform: "ios", since: "2026-11-01T00:00:00.000Z" }],
      endedLanes: [{ id: "ended-new", reason: "orphaned", endedAt: "2026-12-11T09:00:00.000Z" }],
    };

    const merged = mergeLegacyState(
      current,
      { ...legacyState(), version: 2 },
      { directory: "/legacy", projectRoot, projectName: "rocket-chat-reactnative" },
      now,
    );

    expect(merged.sessions.find((session) => session.id === "live-one")?.port).toBe(8150);
    expect(merged.sessions.map((session) => session.id)).toEqual(["live-one", "live-two"]);
    expect(merged.fleetBoots?.[0].bootedAt).toBe("2026-12-11T11:30:00.000Z");
    expect(merged.slimOptOuts?.[0].since).toBe("2026-12-01T00:00:00.000Z");
    expect(merged.endedLanes?.map((entry) => entry.id)).toEqual(["ended-old", "ended-new"]);
    expect(merged.migrations?.[0].sessions).toEqual(["live-two"]);
  });
});

describe("migrateLegacyStateDirectory", () => {
  test("merges once, marks the old folder, and leaves the old state file as it was", () => {
    const legacyDirectory = temporaryDirectory("rocket-chat-reactnative Sim Fleet");
    const stateDirectory = temporaryDirectory("simfleet");
    const legacyStatePath = path.join(legacyDirectory, "state.json");
    fs.writeFileSync(legacyStatePath, JSON.stringify(legacyState()));
    const legacyBytes = fs.readFileSync(legacyStatePath, "utf8");
    const source = { directory: legacyDirectory, projectRoot, projectName: "rocket-chat-reactnative" };

    expect(migrateLegacyStateDirectory(stateDirectory, source, now)).toEqual({
      status: "migrated",
      sessions: ["live-one", "live-two"],
    });
    const migrated = fs.readFileSync(path.join(stateDirectory, "state.json"), "utf8");

    expect(JSON.parse(migrated).version).toBe(2);
    expect(fs.readFileSync(legacyStatePath, "utf8")).toBe(legacyBytes);
    expect(fs.existsSync(path.join(legacyDirectory, MIGRATED_MARKER))).toBe(true);

    expect(migrateLegacyStateDirectory(stateDirectory, source, now)).toEqual({
      status: "already-migrated",
    });
    fs.rmSync(path.join(legacyDirectory, MIGRATED_MARKER));
    expect(migrateLegacyStateDirectory(stateDirectory, source, now)).toEqual({
      status: "already-migrated",
    });
    expect(fs.readFileSync(path.join(stateDirectory, "state.json"), "utf8")).toBe(migrated);
  });

  test("preserves other projects when the shared state version is unknown", () => {
    const legacyDirectory = temporaryDirectory("legacy");
    const stateDirectory = temporaryDirectory("shared");
    const source = { directory: legacyDirectory, projectRoot, projectName: "rocket-chat-reactnative" };
    const sharedFile = path.join(stateDirectory, "state.json");
    const sharedState = JSON.stringify({ version: 3, sessions: [lane("other-project")] });
    fs.writeFileSync(sharedFile, sharedState);
    fs.writeFileSync(path.join(legacyDirectory, "state.json"), JSON.stringify(legacyState()));

    expect(() => migrateLegacyStateDirectory(stateDirectory, source, now)).toThrow("state.json");
    expect(fs.readFileSync(sharedFile, "utf8")).toBe(sharedState);
    expect(fs.existsSync(path.join(legacyDirectory, MIGRATED_MARKER))).toBe(false);
  });

  test("does nothing without an old state file, or when both folders are the same", () => {
    const legacyDirectory = temporaryDirectory("empty Sim Fleet");
    const stateDirectory = temporaryDirectory("simfleet");
    const source = { directory: legacyDirectory, projectRoot, projectName: "empty" };

    expect(migrateLegacyStateDirectory(stateDirectory, source, now)).toEqual({ status: "no-state" });
    expect(migrateLegacyStateDirectory(legacyDirectory, source, now)).toEqual({
      status: "same-directory",
    });
    expect(fs.readdirSync(stateDirectory)).toEqual([]);
    expect(fs.readdirSync(legacyDirectory)).toEqual([]);
  });
});

describe("readStateFile", () => {
  test("reads a version 1 file as version 2 and refuses other versions", () => {
    const directory = temporaryDirectory("state");
    fs.writeFileSync(path.join(directory, "state.json"), JSON.stringify(legacyState()));
    expect(readStateFile(directory)?.version).toBe(2);
    expect(readStateFile(directory)?.sessions).toHaveLength(2);

    fs.writeFileSync(path.join(directory, "state.json"), JSON.stringify({ version: 3, sessions: [] }));
    expect(readStateFile(directory)).toBeNull();
  });
});

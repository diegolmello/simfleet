import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { laneShellVariables, shellExportLine, worktreeLane, type ListedLane } from "../src/lane-env";

const stateDir = "/Users/me/Library/Application Support/app Sim Fleet/agent-device/lane-1";

function evaluated(exportLine: string, names: string[]): Record<string, string> {
  const script = `${exportLine}\n${names.map((name) => `printf '%s\\0' "$${name}"`).join("\n")}`;
  const shell = spawnSync("/bin/sh", ["-c", script], { encoding: "utf8", env: {} });
  const values = shell.stdout.split("\0").slice(0, -1);
  return Object.fromEntries(names.map((name, index) => [name, values[index]]));
}

describe("lane shell variables", () => {
  test("name the lane, device, Metro port, app and agent-device pins of an iOS lane", () => {
    expect(
      laneShellVariables({
        laneId: "lane-1",
        deviceId: "UDID-1",
        port: 8102,
        appId: "chat.rocket.ios",
        agentDeviceEnv: {
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_PLATFORM: "ios",
          AGENT_DEVICE_UDID: "UDID-1",
        },
      }),
    ).toEqual({
      SIMFLEET_LANE_ID: "lane-1",
      SIMFLEET_DEVICE_ID: "UDID-1",
      RCT_METRO_PORT: "8102",
      SIMFLEET_APP_ID: "chat.rocket.ios",
      AGENT_DEVICE_STATE_DIR: stateDir,
      AGENT_DEVICE_PLATFORM: "ios",
      AGENT_DEVICE_UDID: "UDID-1",
    });
  });

  test("add the Android serial and leave out the port of a release lane", () => {
    const variables = laneShellVariables({
      laneId: "lane-2",
      deviceId: "Pixel_API_36",
      serial: "emulator-5554",
      port: null,
      appId: "chat.rocket.android",
      agentDeviceEnv: { AGENT_DEVICE_SERIAL: "emulator-5554" },
    });
    expect(variables.SIMFLEET_SERIAL).toBe("emulator-5554");
    expect(variables).not.toHaveProperty("RCT_METRO_PORT");
  });
});

describe("shell export line", () => {
  test("evaluates in sh to exactly the given values, spaces and quotes included", () => {
    const variables = {
      SIMFLEET_LANE_ID: "lane-1",
      AGENT_DEVICE_STATE_DIR: stateDir,
      SIMFLEET_APP_ID: "it's $HOME `id`",
    };
    const line = shellExportLine(variables);
    expect(line.split("\n")).toHaveLength(1);
    expect(line.startsWith("export SIMFLEET_LANE_ID=lane-1 ")).toBe(true);
    expect(evaluated(line, Object.keys(variables))).toEqual(variables);
  });
});

describe("worktree lane", () => {
  const lane = (overrides: Partial<ListedLane>): ListedLane => ({
    id: "lane",
    platform: "ios",
    worktreePath: "/work/feature",
    simulatorUdid: "UDID-1",
    mode: "debug",
    processRunning: true,
    ...overrides,
  });

  test("picks the running lane of the worktree, matching a trailing slash", () => {
    const lanes = [
      lane({ id: "stopped", processRunning: false }),
      lane({ id: "elsewhere", worktreePath: "/work/develop" }),
      lane({ id: "mine" }),
    ];
    expect(worktreeLane(lanes, "/work/feature/").id).toBe("mine");
  });

  test("treats a lane without a platform as iOS and a release lane as running", () => {
    const lanes = [
      lane({ id: "legacy", platform: undefined }),
      lane({ id: "android", platform: "android", mode: "release", processRunning: false }),
    ];
    expect(worktreeLane(lanes, "/work/feature", "ios").id).toBe("legacy");
    expect(worktreeLane(lanes, "/work/feature", "android").id).toBe("android");
  });

  test("asks for a platform when the worktree holds both, and names lane up when it holds none", () => {
    const lanes = [lane({ id: "ios-lane" }), lane({ id: "android-lane", platform: "android" })];
    expect(() => worktreeLane(lanes, "/work/feature")).toThrow("pass --platform ios|android");
    expect(() => worktreeLane(lanes, "/work/other")).toThrow("run simfleet lane up");
  });

  test("picks the caller's own lane among its subagents' lanes", () => {
    const me = { agent: "claude", sessionId: "me" };
    const tester = { agent: "claude", sessionId: "me/tester" };
    const lanes = [lane({ id: "parent", owner: me }), lane({ id: "tester", owner: tester })];
    expect(worktreeLane(lanes, "/work/feature", "ios", me).id).toBe("parent");
    expect(worktreeLane(lanes, "/work/feature", "ios", tester).id).toBe("tester");
  });

  test("gives a session without a lane its subagent's lane before another session's", () => {
    const me = { agent: "claude", sessionId: "me" };
    const lanes = [
      lane({ id: "other-session", owner: { agent: "claude", sessionId: "other" } }),
      lane({ id: "tester", owner: { agent: "claude", sessionId: "me/tester" } }),
    ];
    expect(worktreeLane(lanes, "/work/feature", "ios", me).id).toBe("tester");
    expect(() =>
      worktreeLane(
        [...lanes, lane({ id: "reviewer", owner: { agent: "claude", sessionId: "me/reviewer" } })],
        "/work/feature",
        "ios",
        me,
      ),
    ).toThrow("holds 2 ios lanes");
  });

  test("never hands a subagent another owner's lane", () => {
    const me = { agent: "claude", sessionId: "me" };
    const lanes = [lane({ id: "parent", owner: me })];
    expect(() =>
      worktreeLane(lanes, "/work/feature", "ios", { agent: "claude", sessionId: "me/tester" }),
    ).toThrow("run simfleet lane up");
    expect(worktreeLane(lanes, "/work/feature", "ios", { agent: "claude", sessionId: "other" }).id).toBe(
      "parent",
    );
  });
});

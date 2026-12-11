import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import {
  parseLaneAgentDeviceDaemons,
  staleLaneAgentDeviceDaemons,
  stopLaneAgentDeviceDaemon,
} from "../src/agent-device-daemons";
import { isProcessRunning } from "../src/system";

const laneRoot = "/Users/me/Library/Application Support/app Sim Fleet/agent-device";
const daemonCommand =
  "/opt/homebrew/Cellar/node/26.3.1/bin/node /opt/homebrew/lib/node_modules/agent-device/dist/src/internal/daemon.js";

describe("lane agent-device daemons", () => {
  test("parse daemons whose state directory is a lane under a root with spaces", () => {
    const listing = [
      `  1537 ${daemonCommand} AGENT_DEVICE_STATE_DIR=${laneRoot}/perf-markdown-Pixel_AP-mx4psmgk AGENT_DEVICE_PLATFORM=android HOME=/Users/me`,
      ` 25480 ${daemonCommand} HOME=/Users/me AGENT_DEVICE_STATE_DIR=${laneRoot}/feat-push-9215283A-mx6k59pq`,
    ].join("\n");
    expect(parseLaneAgentDeviceDaemons(listing, laneRoot)).toEqual([
      { pid: 1537, laneId: "perf-markdown-Pixel_AP-mx4psmgk" },
      { pid: 25480, laneId: "feat-push-9215283A-mx6k59pq" },
    ]);
  });

  test("ignore daemons outside the lane root and agent-device commands that are not the daemon", () => {
    const listing = [
      ` 113 ${daemonCommand} AGENT_DEVICE_STATE_DIR=/w/one/.scratch/qa/agent-device-state HOME=/Users/me`,
      ` 114 ${daemonCommand} HOME=/Users/me`,
      ` 115 ${daemonCommand} AGENT_DEVICE_STATE_DIR=${laneRoot}-other/lane-a HOME=/Users/me`,
      ` 116 ${daemonCommand} AGENT_DEVICE_STATE_DIR=${laneRoot}/lane-a/nested HOME=/Users/me`,
      ` 117 node /opt/homebrew/bin/agent-device mcp AGENT_DEVICE_STATE_DIR=${laneRoot}/lane-a`,
      ` 118 grep internal/daemon.js AGENT_DEVICE_STATE_DIR=${laneRoot}/lane-a`,
    ].join("\n");
    expect(parseLaneAgentDeviceDaemons(listing, laneRoot)).toEqual([]);
  });

  test("a daemon is stale once its lane is no longer active", () => {
    const daemons = [
      { pid: 1, laneId: "live" },
      { pid: 2, laneId: "ended" },
    ];
    expect(staleLaneAgentDeviceDaemons(daemons, new Set(["live"])).map(({ pid }) => pid)).toEqual([2]);
  });

  test("stopping a lane ends only that lane's daemon, after the daemon writes its shutdown record", async () => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "simfleet daemons-"));
    const daemonScript = path.join(fixtureRoot, "agent-device", "dist", "src", "internal", "daemon.js");
    fs.mkdirSync(path.dirname(daemonScript), { recursive: true });
    fs.writeFileSync(
      daemonScript,
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'process.on("SIGTERM", () => setTimeout(() => {',
        '  fs.mkdirSync(process.env.AGENT_DEVICE_STATE_DIR, { recursive: true });',
        '  fs.writeFileSync(path.join(process.env.AGENT_DEVICE_STATE_DIR, "shutdown.log"), "done");',
        "  process.exit(0);",
        "}, 300));",
        'console.log("ready");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const stateRoot = path.join(fixtureRoot, "state root", "agent-device");
    const startDaemon = async (laneId: string) => {
      const daemon = Bun.spawn([process.execPath, daemonScript], {
        env: { ...process.env, AGENT_DEVICE_STATE_DIR: path.join(stateRoot, laneId) },
        stdout: "pipe",
        stderr: "ignore",
      });
      await daemon.stdout.getReader().read();
      return daemon;
    };
    const endedLane = await startDaemon("lane-ended");
    const otherLane = await startDaemon("lane-other");
    try {
      const stopped = await stopLaneAgentDeviceDaemon(path.join(stateRoot, "lane-ended"));
      expect(stopped).toEqual([{ pid: endedLane.pid, laneId: "lane-ended" }]);
      expect(fs.existsSync(path.join(stateRoot, "lane-ended", "shutdown.log"))).toBe(true);
      await endedLane.exited;
      expect(isProcessRunning(otherLane.pid)).toBe(true);
    } finally {
      endedLane.kill();
      otherLane.kill();
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});

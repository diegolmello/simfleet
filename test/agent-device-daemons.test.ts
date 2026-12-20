import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  endedLaneStateDirectories,
  releaseLaneAgentDeviceState,
} from "../src/agent-device-daemons";

let fixtureRoot: string;
let laneStateRoot: string;
let callLog: string;
let binDirectory: string;

const daemonsModule = path.join(import.meta.dir, "..", "src", "agent-device-daemons.ts");

function installFakeAgentDevice(exitCode: number): void {
  const script = path.join(binDirectory, "agent-device");
  fs.writeFileSync(
    script,
    `#!/bin/sh\necho "$@" >> "${callLog}"\n[ ${exitCode} -eq 0 ] || echo "retirement could not be confirmed" >&2\nexit ${exitCode}\n`,
  );
  fs.chmodSync(script, 0o755);
}

async function withFakeAgentDevice(call: string): Promise<unknown> {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const daemons = await import(${JSON.stringify(daemonsModule)}); console.log(JSON.stringify(await daemons.${call}));`,
    ],
    { env: { ...process.env, PATH: `${binDirectory}:${process.env.PATH}` }, stdout: "pipe" },
  );
  return JSON.parse(await new Response(child.stdout).text());
}

function laneFolder(laneId: string): string {
  const directory = path.join(laneStateRoot, laneId);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "daemon.json"), "{}");
  return directory;
}

beforeEach(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "simfleet daemons-"));
  laneStateRoot = path.join(fixtureRoot, "state root", "agent-device");
  callLog = path.join(fixtureRoot, "calls.log");
  binDirectory = path.join(fixtureRoot, "bin");
  fs.mkdirSync(binDirectory);
});

afterEach(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("releaseLaneAgentDeviceState", () => {
  test("asks agent-device to stop the lane's daemon, then removes the lane's folder", async () => {
    installFakeAgentDevice(0);
    const directory = laneFolder("lane-ended");

    expect(
      await withFakeAgentDevice(`releaseLaneAgentDeviceState(${JSON.stringify(directory)})`),
    ).toEqual({ laneId: "lane-ended", released: true });
    expect(fs.readFileSync(callLog, "utf8")).toBe(`daemon stop --state-dir ${directory}\n`);
    expect(fs.existsSync(directory)).toBe(false);
  });

  test("keeps the folder when the daemon could not be stopped, so a later pass can retry", async () => {
    installFakeAgentDevice(1);
    const directory = laneFolder("lane-ended");

    expect(
      await withFakeAgentDevice(`releaseLaneAgentDeviceState(${JSON.stringify(directory)})`),
    ).toEqual({
      laneId: "lane-ended",
      released: false,
      error: "retirement could not be confirmed",
    });
    expect(fs.existsSync(directory)).toBe(true);
  });

  test("has nothing to stop when the lane never made a folder", async () => {
    expect(await releaseLaneAgentDeviceState(path.join(laneStateRoot, "lane-unused"))).toEqual({
      laneId: "lane-unused",
      released: true,
    });
    expect(fs.existsSync(callLog)).toBe(false);
  });
});

describe("ended lane folders", () => {
  test("are the folders of lanes that are no longer active", async () => {
    installFakeAgentDevice(0);
    laneFolder("lane-live");
    const ended = laneFolder("lane-ended");
    fs.writeFileSync(path.join(laneStateRoot, "stray-file"), "");

    expect(endedLaneStateDirectories(laneStateRoot, () => new Set(["lane-live"]))).toEqual([ended]);
    expect(
      await withFakeAgentDevice(
        `releaseEndedLaneAgentDeviceStates(${JSON.stringify(laneStateRoot)}, () => new Set(["lane-live"]))`,
      ),
    ).toEqual([{ laneId: "lane-ended", released: true }]);
    expect(fs.readdirSync(laneStateRoot).sort()).toEqual(["lane-live", "stray-file"]);
  });

  test("are listed before the active lanes are read, so a lane that starts meanwhile keeps its folder", () => {
    laneFolder("lane-ended");
    const activeLaneIds = () => {
      laneFolder("lane-starting");
      return new Set(["lane-starting"]);
    };

    expect(endedLaneStateDirectories(laneStateRoot, activeLaneIds)).toEqual([
      path.join(laneStateRoot, "lane-ended"),
    ]);
  });

  test("are none when no lane has made a folder yet", () => {
    expect(endedLaneStateDirectories(laneStateRoot, () => new Set())).toEqual([]);
  });
});

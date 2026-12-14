import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deviceCommand, saveScreenshot } from "../../src/lane-device";

const lane = { stateDirectory: "/fleet/agent-device/lane", laneId: "lane", target: "emulator-5558" };

test("pins the platform, target and lane state without inheriting routing or runtime settings", () => {
  for (const platform of ["ios", "android"] as const) {
    const target = platform === "ios" ? "9215283A-21AA-43DD-8803-7070E0D1C8FD" : lane.target;
    const operation = ["press", "@e22", "--settle"];
    const command = deviceCommand({ platform, operation }, { ...lane, target });
    expect(command.executable).toBe("/opt/homebrew/bin/node");
    expect(command.args).toEqual([
      "/opt/homebrew/bin/agent-device", "--config", path.resolve(import.meta.dir, "../../src/lane-device-config.json"),
      "--platform", platform, platform === "ios" ? "--udid" : "--serial", target, ...operation,
    ]);
    expect(command.env.AGENT_DEVICE_STATE_DIR).toBe(lane.stateDirectory);
    expect(Object.keys(command.env).sort()).toEqual(["AGENT_DEVICE_STATE_DIR", "ANDROID_HOME", "HOME", "PATH"]);
  }
});

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lane-device-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test("captures privately before publishing a new screenshot without following links", () => {
  const operation = ["screenshot", ".scratch/evidence.png"];
  const command = deviceCommand({ platform: "android", operation }, lane);
  expect(path.dirname(command.args.at(-1)!)).toBe(lane.stateDirectory);
  expect(command.args).not.toContain(operation[1]);
  const source = path.join(root, "capture.png");
  const destination = path.join(root, "evidence.png");
  fs.writeFileSync(source, "capture");
  saveScreenshot(source, destination);
  expect(fs.readFileSync(destination, "utf8")).toBe("capture");
  expect(() => saveScreenshot(source, destination)).toThrow();
  fs.symlinkSync(root, path.join(root, "escape"));
  fs.symlinkSync(source, path.join(root, "link.png"));
  expect(() => saveScreenshot(source, path.join(root, "link.png"))).toThrow();
  expect(() => saveScreenshot(source, path.join(root, "escape", "outside.png"))).toThrow();
  expect(fs.existsSync(path.join(root, "outside.png"))).toBe(false);
});

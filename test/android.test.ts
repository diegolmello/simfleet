import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  emulatorStopCommand,
  installApk,
  isAvdName,
  killEmulatorProcess,
  parseUiAutomatorXml,
  projectAvdslimArgs,
  waitForEmulatorExit,
  withDebugHttpHost,
} from "../src/android";
import { androidPackageFor, projectBundleEnv } from "../src/config";

describe("android support", () => {
  test("parses UIAutomator XML into nodes with depth and pixel bounds", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
      <node index="0" text="" class="android.widget.FrameLayout" package="com.example" bounds="[0,0][1080,2400]">
        <node index="0" text="Sign in &amp; continue" resource-id="com.example:id/cta" class="android.widget.Button" clickable="true" content-desc="" bounds="[40,2000][1040,2140]" />
      </node></hierarchy>`;
    const nodes = parseUiAutomatorXml(xml);
    expect(nodes).toHaveLength(2);
    expect(nodes[1]).toMatchObject({
      depth: 1,
      text: "Sign in & continue",
      resourceId: "com.example:id/cta",
      clickable: true,
      bounds: { x: 40, y: 2000, width: 1000, height: 140 },
    });
  });

  test("stops an online emulator through avdslim", () => {
    expect(emulatorStopCommand({ serial: "emulator-5556", adbState: "device" }, "/bin/adb", "/bin/avdslim")).toEqual([
      "/bin/avdslim",
      ["stop", "emulator-5556", "-f"],
    ]);
  });

  test("stops an offline emulator through its console, which avdslim cannot see", () => {
    expect(emulatorStopCommand({ serial: "emulator-5554", adbState: "offline" }, "/bin/adb", "/bin/avdslim")).toEqual([
      "/bin/adb",
      ["-s", "emulator-5554", "emu", "kill"],
    ]);
  });

  test("stops an emulator through its console when avdslim is not installed", () => {
    expect(emulatorStopCommand({ serial: "emulator-5556", adbState: "device" }, "/bin/adb", null)).toEqual([
      "/bin/adb",
      ["-s", "emulator-5556", "emu", "kill"],
    ]);
  });

  test("waits for the emulator process, not its console, to exit", async () => {
    const avd = `Exit_Test_${process.pid}`;
    const emulator = Bun.spawn(["bash", "-c", `exec -a "qemu-system-aarch64 -avd ${avd} -port 5999" sleep 30`]);
    await expect(waitForEmulatorExit(avd, 1_000)).rejects.toThrow(`Emulator ${avd} did not exit within 1s`);
    const exited = waitForEmulatorExit(avd, 10_000);
    emulator.kill();
    await expect(exited).resolves.toBeUndefined();
  });

  test("kills an emulator process that never reached adb", async () => {
    const avd = `Kill_Test_${process.pid}`;
    const emulator = Bun.spawn(["bash", "-c", `exec -a "qemu-system-aarch64 -avd ${avd} -port 5997" sleep 30`]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await killEmulatorProcess(avd, 2_000);
    expect(await emulator.exited).not.toBe(0);
    await expect(waitForEmulatorExit(avd, 100)).resolves.toBeUndefined();
  });

  test("escalates to SIGKILL when the emulator ignores SIGTERM", async () => {
    const avd = `Stubborn_Test_${process.pid}`;
    const emulator = Bun.spawn([
      "bash",
      "-c",
      `exec -a "qemu-system-aarch64 -avd ${avd} -port 5995" perl -e '$SIG{TERM} = "IGNORE"; sleep 30'`,
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await killEmulatorProcess(avd, 500);
    expect(emulator.signalCode).toBe("SIGKILL");
  });

  test("does nothing when no emulator process runs for the AVD", async () => {
    await expect(killEmulatorProcess(`Absent_${process.pid}`, 100)).resolves.toBeUndefined();
  });

  test("accepts AVD names and rejects path-like identifiers", () => {
    expect(isAvdName("Pixel_9_API_35")).toBe(true);
    for (const name of ["../x", "a/b", "", "has space"]) expect(isAvdName(name)).toBe(false);
  });

  test("Android package falls back to the bundle identifier", () => {
    expect(androidPackageFor("debug")).toBe("com.example.fixture.dev");
    expect(androidPackageFor("release")).toBe("com.example.fixture.android");
  });

  test("renders project Metro env templates per lane", () => {
    expect(projectBundleEnv({ environment: "staging", mode: "debug", port: 8201 })).toEqual({
      APP_ENV: "staging",
      METRO_PORT_ECHO: "8201",
      APP_VARIANT: "dev",
    });
  });
});

describe("React Native Metro host pinning", () => {
  test("creates the preferences file when the app has none", () => {
    expect(withDebugHttpHost(null, "localhost:8102")).toContain(
      '<map><string name="debug_http_host">localhost:8102</string></map>',
    );
  });

  test("replaces an existing host and keeps other preferences", () => {
    const xml = `<map>\n<boolean name="js_dev_mode_debug" value="true" />\n<string name="debug_http_host">10.0.2.2:8081</string>\n</map>`;
    const updated = withDebugHttpHost(xml, "localhost:8102");
    expect(updated).toContain('<string name="debug_http_host">localhost:8102</string>');
    expect(updated).toContain('<boolean name="js_dev_mode_debug" value="true" />');
    expect(updated).not.toContain("10.0.2.2");
  });

  test("adds the host to existing preferences", () => {
    expect(withDebugHttpHost('<map>\n<boolean name="a" value="true" />\n</map>', "localhost:8100")).toBe(
      '<map>\n<boolean name="a" value="true" />\n<string name="debug_http_host">localhost:8100</string></map>',
    );
  });
});

describe("avdslim project args", () => {
  test("drop help flags, which avdslim subcommands ignore and run anyway", () => {
    expect(projectAvdslimArgs(["--keep=com.example", "--help", "-h", "--ram=3072"])).toEqual([
      "--keep=com.example",
      "--ram=3072",
    ]);
  });

  test("default to no extra args", () => {
    expect(projectAvdslimArgs(undefined)).toEqual([]);
  });
});

describe("APK install", () => {
  const originalPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = originalPath;
  });

  function fakeAdb(script: string): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-adb-"));
    const callLog = path.join(directory, "calls.log");
    fs.writeFileSync(
      path.join(directory, "adb"),
      `#!/bin/bash\necho "$*" >> "${callLog}"\n${script}\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${directory}${path.delimiter}${originalPath}`;
    return callLog;
  }

  test("replaces an installed copy signed with another key", async () => {
    const callLog = fakeAdb(`case "$*" in
  *"install -r"*) echo "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Package chat.example signatures do not match]"; exit 1 ;;
  *) echo "Success" ;;
esac`);
    await installApk("emulator-5554", "chat.example", "/builds/app.apk");
    expect(fs.readFileSync(callLog, "utf8").trim().split("\n")).toEqual([
      "-s emulator-5554 install -r /builds/app.apk",
      "-s emulator-5554 uninstall chat.example",
      "-s emulator-5554 install /builds/app.apk",
    ]);
  });

  test("keeps the installed copy when the update fails for another reason", async () => {
    const callLog = fakeAdb(`echo "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]"; exit 1`);
    await expect(installApk("emulator-5554", "chat.example", "/builds/app.apk")).rejects.toThrow(
      "INSTALL_FAILED_INSUFFICIENT_STORAGE",
    );
    expect(fs.readFileSync(callLog, "utf8")).not.toContain("uninstall");
  });
});

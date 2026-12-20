import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";

const nativeModule = path.join(import.meta.dir, "..", "..", "src", "native.ts");
const defaultRoot = path.join(import.meta.dir, "..", "fixtures", "alpha");
const projectConfig = await Bun.file(path.join(defaultRoot, ".sim-fleet", "project.json")).json();
const simulatorUdid = "00000000-0000-0000-0000-000000000001";
const secondSimulatorUdid = "00000000-0000-0000-0000-000000000002";

function createOneProject(debugBundleId = "com.example.fixture.dev"): string {
  const worktreePath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-one-native-")));
  const configDirectory = path.join(worktreePath, ".sim-fleet");
  fs.mkdirSync(configDirectory);
  fs.writeFileSync(path.join(configDirectory, "project.json"), JSON.stringify({ ...projectConfig, framework: "one" }));
  fs.writeFileSync(path.join(worktreePath, "package.json"), JSON.stringify({ scripts: { "build:ios": "bun build.ts" } }));
  fs.writeFileSync(path.join(worktreePath, "build.ts"), `
    import fs from "node:fs";
    const debug = process.env.APP_VARIANT === "dev";
    const app = debug ? ".one/native/ios-simulator/Fixture Dev.app" : ".one/native/ios-simulator/Fixture.app";
    const bundleId = debug ? ${JSON.stringify(debugBundleId)} : "com.example.fixture";
    fs.appendFileSync("steps", debug ? "build debug\\n" : "build release\\n");
    fs.writeFileSync("build-environment", process.env.APP_ENV + ":" + process.env.METRO_PORT_ECHO);
    fs.mkdirSync(app + "/assets/javascript", { recursive: true });
    if (!fs.existsSync(app + "/assets/link")) fs.symlinkSync(".", app + "/assets/link");
    fs.writeFileSync(app + "/assets/javascript/bundle.js", fs.readFileSync("App.js"));
    if (!fs.existsSync(app + "/Fixture")) fs.writeFileSync(app + "/Fixture", "same executable");
    if (!fs.existsSync(app + "/Info.plist")) fs.writeFileSync(app + "/Info.plist", '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>' + bundleId + '</string><key>CFBundleExecutable</key><string>Fixture</string></dict></plist>');
  `);
  fs.writeFileSync(path.join(worktreePath, "xcrun"), `#!/usr/bin/env bun
    import fs from "node:fs";
    const [, command, udid, app] = process.argv.slice(2);
    if (command === "install") {
      fs.appendFileSync("steps", "install start\\n");
      await Bun.sleep(50);
      fs.appendFileSync(udid, fs.readFileSync(app + "/assets/javascript/bundle.js"));
      fs.writeFileSync("installed-app", app);
      fs.appendFileSync("steps", "install finish\\n");
    } else if (command === "get_app_container" && fs.existsSync("installed-app")) {
      console.log(fs.readFileSync("installed-app", "utf8"));
    } else {
      process.exit(1);
    }
  `, { mode: 0o755 });
  fs.writeFileSync(path.join(worktreePath, "App.js"), "fixture app");
  return worktreePath;
}

function runNative(worktreePath: string, script: string) {
  return Bun.spawnSync([process.execPath, "-e", `
    import { ensureOneApp, nativeBuildPlan } from ${JSON.stringify(nativeModule)};
    import { PROJECTS } from ${JSON.stringify(path.join(path.dirname(nativeModule), "config.ts"))};
    const project = PROJECTS.forWorktree(process.cwd());
    ${script}
  `], {
    cwd: worktreePath,
    env: {
      ...process.env,
      PATH: `${worktreePath}${path.delimiter}${process.env.PATH}`,
      SIM_FLEET_PROJECT_ROOT: defaultRoot,
      SIM_FLEET_STATE_DIR: path.join(worktreePath, "state"),
    },
  });
}

describe("One native builds", () => {
  test("plans a fresh iOS build without a cache lookup", () => {
    const worktreePath = createOneProject();
    const completed = runNative(worktreePath, `console.log(JSON.stringify(await nativeBuildPlan(project, process.cwd(), "debug")));`);
    expect(completed.stderr.toString()).toBe("");
    expect(completed.exitCode).toBe(0);
    expect(JSON.parse(completed.stdout.toString())).toMatchObject({
      platform: "ios",
      bundleId: "com.example.fixture.dev",
      fingerprint: "uncached",
      cacheHit: false,
      artifactPath: null,
      decision: "build",
    });
  });

  test("rebuilds and reinstalls when only the nested embedded app code changes", () => {
    const worktreePath = createOneProject();
    const completed = runNative(worktreePath, `
      await Bun.write("App.js", "first\\n");
      await ensureOneApp(project, process.cwd(), "${simulatorUdid}", "debug");
      await Bun.write("App.js", "second\\n");
      const ensured = await ensureOneApp(project, process.cwd(), "${simulatorUdid}", "debug");
      console.log(JSON.stringify(ensured));
    `);
    expect(completed.stderr.toString()).toBe("");
    expect(completed.exitCode).toBe(0);
    expect(JSON.parse(completed.stdout.toString())).toMatchObject({
      artifactPath: path.join(worktreePath, ".one", "native", "ios-simulator", "Fixture Dev.app"),
      cacheHit: false,
      cacheOutcome: "built",
      installed: true,
    });
    expect(fs.readFileSync(path.join(worktreePath, simulatorUdid), "utf8")).toBe("first\nsecond\n");
  }, 20_000);

  test("finishes installing one build before another mode builds in the same worktree", () => {
    const worktreePath = createOneProject();
    const completed = runNative(worktreePath, `
      await Promise.all([
        ensureOneApp(project, process.cwd(), "${simulatorUdid}", "debug"),
        ensureOneApp(project, process.cwd() + "/.", "${secondSimulatorUdid}", "release"),
      ]);
    `);
    expect(completed.stderr.toString()).toBe("");
    expect(completed.exitCode).toBe(0);
    const steps = fs.readFileSync(path.join(worktreePath, "steps"), "utf8").trim().split("\n");
    expect(steps).toHaveLength(6);
    expect([steps[0], steps[3]].sort()).toEqual(["build debug", "build release"]);
    expect(steps.slice(1, 3)).toEqual(["install start", "install finish"]);
    expect(steps.slice(4)).toEqual(["install start", "install finish"]);
  }, 20_000);

  test("builds for staging and calls the install guard after building", () => {
    const worktreePath = createOneProject();
    const completed = runNative(worktreePath, `
      import fs from "node:fs";
      await ensureOneApp(project, process.cwd(), "${simulatorUdid}", "release", {
        environment: "staging",
        beforeInstall() {
          fs.appendFileSync("steps", "guard\\n");
        },
      });
    `);
    expect(completed.stderr.toString()).toBe("");
    expect(completed.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(worktreePath, "build-environment"), "utf8")).toBe("staging:embedded");
    expect(fs.readFileSync(path.join(worktreePath, "steps"), "utf8")).toBe(
      "build release\nguard\ninstall start\ninstall finish\n",
    );
  }, 20_000);

  test("rejects an unchanged app after the build script succeeds", () => {
    const worktreePath = createOneProject();
    const completed = runNative(worktreePath, `
      await ensureOneApp(project, process.cwd(), "${simulatorUdid}", "debug");
      await Bun.write("build.ts", "");
      await ensureOneApp(project, process.cwd(), "${secondSimulatorUdid}", "debug");
    `);
    expect(completed.exitCode).toBe(1);
    expect(completed.stderr.toString()).toContain("One iOS build did not update");
    expect(fs.existsSync(path.join(worktreePath, secondSimulatorUdid))).toBe(false);
  }, 20_000);

  test("rejects an app with a different bundle identifier before installation", () => {
    const worktreePath = createOneProject("com.example.different");
    const completed = runNative(worktreePath, `await ensureOneApp(project, process.cwd(), "${simulatorUdid}", "debug");`);
    expect(completed.exitCode).toBe(1);
    expect(completed.stderr.toString()).toContain("One iOS build produced com.example.different; expected com.example.fixture.dev");
    expect(fs.existsSync(path.join(worktreePath, simulatorUdid))).toBe(false);
  }, 20_000);

  test("rejects Android before building", () => {
    const worktreePath = createOneProject();
    const completed = runNative(worktreePath, `await ensureOneApp(project, process.cwd(), "emulator-5554", "debug");`);
    expect(completed.exitCode).toBe(1);
    expect(completed.stderr.toString()).toContain("One native builds support iOS simulators only");
    expect(fs.existsSync(path.join(worktreePath, "steps"))).toBe(false);
  });
});

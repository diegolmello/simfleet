import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

const provider = require("../src/local-build-cache.cjs") as {
  calculateFingerprintHash: (context: CacheContext, options?: CacheOptions) => Promise<string>;
  resolveBuildCache: (
    context: CacheContext,
    options: CacheOptions & { rebuild?: boolean },
  ) => Promise<string | null>;
  uploadBuildCache: (context: CacheContext, options: CacheOptions) => Promise<void>;
  calculateFingerprintInputs: (context: CacheContext, options?: CacheOptions) => Promise<NativeInputs>;
  recordBuildCreatedFiles: (
    context: CacheContext,
    inputsBeforeBuild: NativeInputs,
    options?: CacheOptions,
  ) => Promise<string | null>;
  _testing: {
    entryDirectory: (context: CacheContext, options: CacheOptions) => string;
    cachedApp: (entry: string) => string | null;
  };
};

const nativeFingerprint = require("../src/native-fingerprint.cjs") as {
  nativeInputEntries: (projectRoot: string, platform: string) => { key: string }[];
};

type NativeInputs = { fingerprint: string; digests: Record<string, string> };

type CacheContext = {
  platform: string;
  fingerprintHash: string;
  projectRoot: string;
  runOptions: { configuration: string };
  buildPath?: string;
};

type CacheOptions = { cacheDirectory: string; waitTimeoutMs?: number; maxCacheGb?: number };

const temporaryRoots: string[] = [];

function cacheInside(root: string): CacheOptions {
  return { cacheDirectory: path.join(root, ".fleet-cache") };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("local Expo native build cache", () => {
  test("JS and runtime-environment changes reuse the same native fingerprint", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-fingerprint-test-"));
    temporaryRoots.push(root);
    fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"expo":"54.0.0"}}\n');
    fs.writeFileSync(path.join(root, "app.config.js"), "module.exports={expo:{name:'Example'}};\n");
    fs.writeFileSync(path.join(root, "App.tsx"), "export default 'one';\n");
    const context = {
      platform: "ios",
      projectRoot: root,
      runOptions: { configuration: "Debug" },
      fingerprintHash: "unused",
    };

    const before = await provider.calculateFingerprintHash(context, cacheInside(root));
    fs.writeFileSync(path.join(root, "App.tsx"), "export default 'two';\n");
    fs.writeFileSync(
      path.join(root, "package.json"),
      '{"scripts":{"fleet":"bun tools/sim-fleet/server.ts"},"dependencies":{"expo":"54.0.0"}}\n',
    );
    const previousEnvironment = process.env.APP_ENVIRONMENT;
    process.env.APP_ENVIRONMENT = "staging";
    const after = await provider.calculateFingerprintHash(context, cacheInside(root));
    if (previousEnvironment === undefined) delete process.env.APP_ENVIRONMENT;
    else process.env.APP_ENVIRONMENT = previousEnvironment;

    expect(after).toBe(before);
  });

  test("dependency changes invalidate the native fingerprint", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-fingerprint-test-"));
    temporaryRoots.push(root);
    fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"expo":"54.0.0"}}\n');
    const context = {
      platform: "ios",
      projectRoot: root,
      runOptions: { configuration: "Debug" },
      fingerprintHash: "unused",
    };

    const before = await provider.calculateFingerprintHash(context, cacheInside(root));
    fs.writeFileSync(
      path.join(root, "package.json"),
      '{"dependencies":{"expo":"54.0.0","react-native-camera":"1.0.0"}}\n',
    );
    const after = await provider.calculateFingerprintHash(context, cacheInside(root));

    expect(after).not.toBe(before);
  });

  test("debug and release shells use different native fingerprints", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-fingerprint-test-"));
    temporaryRoots.push(root);
    fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"expo":"54.0.0"}}\n');
    const base = {
      platform: "ios",
      projectRoot: root,
      fingerprintHash: "unused",
    };

    const options = cacheInside(root);
    const debug = await provider.calculateFingerprintHash(
      { ...base, runOptions: { configuration: "Debug" } },
      options,
    );
    const release = await provider.calculateFingerprintHash(
      { ...base, runOptions: { configuration: "Release" } },
      options,
    );

    expect(release).not.toBe(debug);
  });

  test("native configuration changes invalidate the fingerprint", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-fingerprint-test-"));
    temporaryRoots.push(root);
    fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"expo":"54.0.0"}}\n');
    fs.writeFileSync(path.join(root, "app.config.js"), "module.exports={expo:{scheme:'one'}};\n");
    const context = {
      platform: "ios",
      projectRoot: root,
      runOptions: { configuration: "Debug" },
      fingerprintHash: "unused",
    };

    const before = await provider.calculateFingerprintHash(context, cacheInside(root));
    fs.writeFileSync(path.join(root, "app.config.js"), "module.exports={expo:{scheme:'two'}};\n");
    const after = await provider.calculateFingerprintHash(context, cacheInside(root));

    expect(after).not.toBe(before);
  });

  test("publishes and resolves an app bundle", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-cache-test-"));
    temporaryRoots.push(root);
    const sourceApp = path.join(root, "source", "Example.app");
    fs.mkdirSync(sourceApp, { recursive: true });
    fs.writeFileSync(path.join(sourceApp, "Example"), "binary");
    const context = {
      platform: "ios",
      fingerprintHash: "native-inputs",
      projectRoot: "/project-a",
      runOptions: { configuration: "Debug" },
    };

    await provider.uploadBuildCache({ ...context, buildPath: sourceApp }, { cacheDirectory: root });
    const hit = await provider.resolveBuildCache(context, { cacheDirectory: root });

    expect(hit).not.toBeNull();
    expect(fs.readFileSync(path.join(hit!, "Example"), "utf8")).toBe("binary");
  });

  test("publishes and resolves an Android apk", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-cache-test-"));
    temporaryRoots.push(root);
    const sourceApk = path.join(root, "source", "app-debug.apk");
    fs.mkdirSync(path.dirname(sourceApk), { recursive: true });
    fs.writeFileSync(sourceApk, "apk-bytes");
    const context = {
      platform: "android",
      fingerprintHash: "native-inputs",
      projectRoot: "/project-a",
      runOptions: { configuration: "Debug" },
    };

    await provider.uploadBuildCache({ ...context, buildPath: sourceApk }, { cacheDirectory: root });
    const hit = await provider.resolveBuildCache(context, { cacheDirectory: root });

    expect(hit).toEndWith("app-debug.apk");
    expect(fs.readFileSync(hit!, "utf8")).toBe("apk-bytes");
  });

  test("a miss claims the fingerprint for one builder", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-cache-test-"));
    temporaryRoots.push(root);
    const context = {
      platform: "ios",
      fingerprintHash: "new-native-inputs",
      projectRoot: "/project-b",
      runOptions: { configuration: "Release" },
    };

    expect(
      await provider.resolveBuildCache(context, { cacheDirectory: root, waitTimeoutMs: 10 }),
    ).toBeNull();
  });

  test("cache entries are shared across runtime environments", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-cache-test-"));
    temporaryRoots.push(root);
    const context = {
      platform: "ios",
      fingerprintHash: "same-native-shell",
      projectRoot: "/project",
      runOptions: { configuration: "Debug" },
    };
    const previousEnvironment = process.env.APP_ENVIRONMENT;
    process.env.APP_ENVIRONMENT = "staging";
    const staging = provider._testing.entryDirectory(context, { cacheDirectory: root });
    process.env.APP_ENVIRONMENT = "production";
    const production = provider._testing.entryDirectory(context, { cacheDirectory: root });
    if (previousEnvironment === undefined) delete process.env.APP_ENVIRONMENT;
    else process.env.APP_ENVIRONMENT = previousEnvironment;

    expect(staging).toBe(production);
  });
});

describe("native build cache size cap", () => {
  const megabyte = 1024 ** 2;
  const capOfTwoAndAHalfMegabytes = 2.5 / 1024;

  function cacheRoot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-cache-cap-test-"));
    temporaryRoots.push(root);
    return root;
  }

  function contextFor(fingerprintHash: string) {
    return {
      platform: "ios",
      fingerprintHash,
      projectRoot: "/project",
      runOptions: { configuration: "Debug" },
    };
  }

  async function publish(root: string, fingerprintHash: string, maxCacheGb: number) {
    const sourceApp = path.join(root, "source", fingerprintHash, "Example.app");
    fs.mkdirSync(sourceApp, { recursive: true });
    fs.writeFileSync(path.join(sourceApp, "Example"), Buffer.alloc(megabyte, 1));
    await provider.uploadBuildCache(
      { ...contextFor(fingerprintHash), buildPath: sourceApp },
      { cacheDirectory: root, maxCacheGb },
    );
    fs.rmSync(path.join(root, "source"), { recursive: true, force: true });
    return provider._testing.entryDirectory(contextFor(fingerprintHash), { cacheDirectory: root });
  }

  function setLastUsed(entry: string, minutesAgo: number) {
    const time = new Date(Date.now() - minutesAgo * 60_000);
    fs.utimesSync(entry, time, time);
  }

  test("a publish over the cap evicts the least recently used entries", async () => {
    const root = cacheRoot();
    const oldest = await publish(root, "oldest", 0);
    const older = await publish(root, "older", 0);
    setLastUsed(oldest, 30);
    setLastUsed(older, 20);

    const newest = await publish(root, "newest", capOfTwoAndAHalfMegabytes);

    expect(fs.existsSync(oldest)).toBe(false);
    expect(fs.existsSync(older)).toBe(true);
    expect(fs.existsSync(newest)).toBe(true);
  });

  test("a cache hit keeps an old entry from being evicted", async () => {
    const root = cacheRoot();
    const reused = await publish(root, "reused", 0);
    const unused = await publish(root, "unused", 0);
    setLastUsed(reused, 30);
    setLastUsed(unused, 20);

    expect(provider._testing.cachedApp(reused)).not.toBeNull();
    await publish(root, "newest", capOfTwoAndAHalfMegabytes);

    expect(fs.existsSync(reused)).toBe(true);
    expect(fs.existsSync(unused)).toBe(false);
  });

  test("an entry being built is never evicted", async () => {
    const root = cacheRoot();
    const building = await publish(root, "building", 0);
    fs.writeFileSync(path.join(building, "build.lock"), "{}");
    setLastUsed(building, 30);

    await publish(root, "newest", 1 / 1024 / 1024);

    expect(fs.existsSync(building)).toBe(true);
  });

  test("a cap of 0 keeps every entry", async () => {
    const root = cacheRoot();
    const first = await publish(root, "first", 0);
    setLastUsed(first, 30);

    await publish(root, "second", 0);

    expect(fs.existsSync(first)).toBe(true);
  });
});

describe("native fingerprint inputs", () => {
  function temporaryDirectory(prefix: string) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    temporaryRoots.push(directory);
    return directory;
  }

  function writeFile(root: string, relative: string, contents: string) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), contents);
  }

  function gitRepository(root: string) {
    execFileSync("git", ["init", "-q", root]);
    writeFile(root, ".gitignore", "Pods/\nbuild/\n.gradle/\nnode_modules/\n");
  }

  function commitAll(root: string) {
    execFileSync("git", ["-C", root, "add", "-A"]);
    execFileSync("git", [
      "-C",
      root,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "fixture",
    ]);
  }

  function project(dependencies: Record<string, string> = {}) {
    const root = temporaryDirectory("fleet-fingerprint-project-");
    gitRepository(root);
    writeFile(root, "package.json", JSON.stringify({ dependencies }));
    writeFile(root, "ios/AppDelegate.swift", "class AppDelegate {}\n");
    writeFile(root, "android/app/build.gradle", "android {}\n");
    commitAll(root);
    return root;
  }

  function fingerprint(root: string, cacheDirectory: string, platform = "ios") {
    return provider.calculateFingerprintHash(
      { platform, projectRoot: root, runOptions: { configuration: "Debug" }, fingerprintHash: "unused" },
      { cacheDirectory },
    );
  }

  test("an untracked iOS file changes the fingerprint, and so does each later edit to it", async () => {
    const root = project();
    const cache = temporaryDirectory("fleet-fingerprint-cache-");

    const committed = await fingerprint(root, cache);
    writeFile(root, "ios/X.swift", "let edge = 1\n");
    const added = await fingerprint(root, cache);
    writeFile(root, "ios/X.swift", "let edge = 2 // longer\n");
    const edited = await fingerprint(root, cache);

    expect(added).not.toBe(committed);
    expect(edited).not.toBe(added);
  });

  test("ignored build output under the platform folders leaves the fingerprint alone", async () => {
    const root = project();
    const cache = temporaryDirectory("fleet-fingerprint-cache-");

    const iosBefore = await fingerprint(root, cache, "ios");
    const androidBefore = await fingerprint(root, cache, "android");
    writeFile(root, "ios/Pods/Manifest.lock", "pods\n");
    writeFile(root, "ios/build/output.o", "object\n");
    writeFile(root, "android/.gradle/state.bin", "gradle\n");
    writeFile(root, "android/app/build/outputs/app.apk", "apk\n");

    expect(await fingerprint(root, cache, "ios")).toBe(iosBefore);
    expect(await fingerprint(root, cache, "android")).toBe(androidBefore);
  });

  test("a project outside git still hashes its platform folder, leaving out build output", async () => {
    const root = temporaryDirectory("fleet-fingerprint-nogit-");
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    writeFile(root, "package.json", "{}");
    writeFile(root, "ios/AppDelegate.swift", "class AppDelegate {}\n");

    const before = await fingerprint(root, cache);
    writeFile(root, "ios/Pods/Manifest.lock", "pods\n");
    writeFile(root, "ios/build/output.o", "object\n");
    const withBuildOutput = await fingerprint(root, cache);
    writeFile(root, "ios/AppDelegate.swift", "class AppDelegate { let edited = true }\n");
    const edited = await fingerprint(root, cache);

    expect(withBuildOutput).toBe(before);
    expect(edited).not.toBe(before);
  });

  test("native code of a listed dependency counts, its JavaScript does not", async () => {
    const root = project({ "react-native-camera": "1.0.0" });
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    writeFile(root, "node_modules/react-native-camera/package.json", '{"name":"react-native-camera"}');
    writeFile(root, "node_modules/react-native-camera/src/index.js", "export default 1;\n");
    writeFile(root, "node_modules/react-native-camera/ios/Camera.m", "@implementation Camera @end\n");
    writeFile(root, "node_modules/react-native-camera/android/build/generated.java", "class Generated {}\n");

    const before = await fingerprint(root, cache);
    writeFile(root, "node_modules/react-native-camera/src/index.js", "export default 2;\n");
    writeFile(root, "node_modules/react-native-camera/android/build/generated.java", "class Changed {}\n");
    const afterJavaScript = await fingerprint(root, cache);
    writeFile(root, "node_modules/react-native-camera/ios/Camera.m", "@implementation Camera - (void)edit {} @end\n");
    const afterNative = await fingerprint(root, cache);
    writeFile(root, "node_modules/react-native-camera/react-native-camera.podspec", "Pod::Spec.new\n");
    const afterPodspec = await fingerprint(root, cache);

    expect(afterJavaScript).toBe(before);
    expect(afterNative).not.toBe(before);
    expect(afterPodspec).not.toBe(afterNative);
  });

  test("react-native's own native folders count", async () => {
    const root = project({ "react-native": "0.80.0" });
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    writeFile(root, "node_modules/react-native/ReactCommon/jsi/jsi.cpp", "int jsi = 1;\n");

    const before = await fingerprint(root, cache);
    writeFile(root, "node_modules/react-native/ReactCommon/jsi/jsi.cpp", "int jsi = 2;\n");

    expect(await fingerprint(root, cache)).not.toBe(before);
  });

  test("an unlisted dependency or a dependency without native code leaves the fingerprint alone", async () => {
    const root = project({ lodash: "4.0.0" });
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    writeFile(root, "node_modules/lodash/index.js", "module.exports = 1;\n");

    const before = await fingerprint(root, cache);
    writeFile(root, "node_modules/lodash/index.js", "module.exports = 2;\n");
    writeFile(root, "node_modules/unlisted/ios/Unlisted.m", "@implementation Unlisted @end\n");

    expect(await fingerprint(root, cache)).toBe(before);
  });

  test("a symlinked workspace package counts for its native code, not its JavaScript", async () => {
    const root = project({ "@app/native-kit": "workspace:*" });
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    writeFile(root, "packages/native-kit/package.json", '{"name":"@app/native-kit"}');
    writeFile(root, "packages/native-kit/src/index.ts", "export const kit = 1;\n");
    writeFile(root, "packages/native-kit/android/src/main/Kit.kt", "class Kit\n");
    fs.mkdirSync(path.join(root, "node_modules", "@app"), { recursive: true });
    fs.symlinkSync(path.join(root, "packages", "native-kit"), path.join(root, "node_modules", "@app", "native-kit"));

    const before = await fingerprint(root, cache, "android");
    writeFile(root, "packages/native-kit/src/index.ts", "export const kit = 2;\n");
    const afterJavaScript = await fingerprint(root, cache, "android");
    writeFile(root, "packages/native-kit/android/src/main/Kit.kt", "class Kit { val edited = true }\n");
    const afterNative = await fingerprint(root, cache, "android");

    expect(afterJavaScript).toBe(before);
    expect(afterNative).not.toBe(before);
  });

  test("a linked worktree without its own project config uses the main checkout's", async () => {
    const main = project();
    writeFile(main, "sdk/Native.m", "@implementation Native @end\n");
    commitAll(main);
    writeFile(main, ".git/info/exclude", ".sim-fleet/\n");
    writeFile(
      main,
      ".sim-fleet/project.json",
      JSON.stringify({ projectName: "fixture-app", nativeFingerprint: { localNativeDirectories: ["sdk"] } }),
    );
    const worktree = path.join(temporaryDirectory("fleet-fingerprint-worktree-"), "feature");
    execFileSync("git", ["-C", main, "worktree", "add", "-q", "--detach", worktree]);
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    const context = (projectRoot: string) => ({
      platform: "ios",
      projectRoot,
      runOptions: { configuration: "Debug" },
      fingerprintHash: "same",
    });

    const projectCache = {} as CacheOptions;

    const mainFingerprint = await fingerprint(main, cache);
    const worktreeFingerprint = await fingerprint(worktree, cache);
    writeFile(worktree, "sdk/Native.m", "@implementation Native - (void)edit {} @end\n");
    const afterDeclaredInputEdit = await fingerprint(worktree, cache);

    expect(worktreeFingerprint).toBe(mainFingerprint);
    expect(afterDeclaredInputEdit).not.toBe(worktreeFingerprint);
    expect(provider._testing.entryDirectory(context(worktree), projectCache)).toBe(
      provider._testing.entryDirectory(context(main), projectCache),
    );
    expect(provider._testing.entryDirectory(context(main), projectCache)).toContain(
      `${path.sep}fixture-app Sim Fleet${path.sep}`,
    );
  });

  test("a linked worktree with its own project config still uses the main checkout's", async () => {
    const main = project();
    writeFile(main, ".git/info/exclude", ".sim-fleet/\n");
    writeFile(main, ".sim-fleet/project.json", JSON.stringify({ projectName: "fixture-app" }));
    const worktree = path.join(temporaryDirectory("fleet-fingerprint-worktree-"), "feature");
    execFileSync("git", ["-C", main, "worktree", "add", "-q", "--detach", worktree]);
    writeFile(worktree, ".sim-fleet/project.json", JSON.stringify({ projectName: "stale-copy" }));
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    const worktreeContext = {
      platform: "ios",
      projectRoot: worktree,
      runOptions: { configuration: "Debug" },
      fingerprintHash: "same",
    };

    expect(await fingerprint(worktree, cache)).toBe(await fingerprint(main, cache));
    expect(provider._testing.entryDirectory(worktreeContext, {} as CacheOptions)).toContain(
      `${path.sep}fixture-app Sim Fleet${path.sep}`,
    );
  });

  test("a GIT_DIR set by a calling hook does not redirect the main checkout lookup", () => {
    const main = project();
    const worktree = path.join(temporaryDirectory("fleet-fingerprint-worktree-"), "feature");
    execFileSync("git", ["-C", main, "worktree", "add", "-q", "--detach", worktree]);
    const unrelated = project();
    const gitCheckoutModule = path.resolve(import.meta.dir, "../src/git-checkout.cjs");

    const resolvedMain = execFileSync(
      process.execPath,
      ["-e", `console.log(require(${JSON.stringify(gitCheckoutModule)}).mainCheckoutFor(${JSON.stringify(worktree)}))`],
      { encoding: "utf8", env: { ...process.env, GIT_DIR: path.join(unrelated, ".git") } },
    ).trim();

    expect(fs.realpathSync(resolvedMain)).toBe(fs.realpathSync(main));
  });

  test("a worktree created after a failed lookup at its path still finds its main checkout", () => {
    const main = project();
    const worktree = path.join(temporaryDirectory("fleet-fingerprint-worktree-"), "feature");
    const gitCheckout = require("../src/git-checkout.cjs") as {
      mainCheckoutFor: (directory: string) => string | null;
    };

    const beforeCreation = gitCheckout.mainCheckoutFor(worktree);
    execFileSync("git", ["-C", main, "worktree", "add", "-q", "--detach", worktree]);
    const afterCreation = gitCheckout.mainCheckoutFor(worktree);

    expect(beforeCreation).toBeNull();
    expect(fs.realpathSync(afterCreation ?? "")).toBe(fs.realpathSync(main));
  });

  test("a dependency's native folder that is a symlink counts", async () => {
    const root = project({ "@app/linked-kit": "1.0.0" });
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    writeFile(root, "native-sources/ios/Kit.m", "@implementation Kit @end\n");
    writeFile(root, "node_modules/@app/linked-kit/package.json", '{"name":"@app/linked-kit"}');
    fs.symlinkSync(path.join(root, "native-sources", "ios"), path.join(root, "node_modules/@app/linked-kit/ios"));

    const before = await fingerprint(root, cache);
    writeFile(root, "native-sources/ios/Kit.m", "@implementation Kit - (void)edit {} @end\n");

    expect(await fingerprint(root, cache)).not.toBe(before);
  });

  test("a native folder that cannot be read leaves the dependency's other native folders counted", async () => {
    const root = project({ "react-native-looped": "1.0.0" });
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    const packageRoot = "node_modules/react-native-looped";
    writeFile(root, `${packageRoot}/package.json`, JSON.stringify({ name: "react-native-looped" }));
    writeFile(root, `${packageRoot}/ios/Looped.m`, "@implementation Looped @end\n");
    fs.symlinkSync("android", path.join(root, packageRoot, "android"));

    const before = await fingerprint(root, cache);
    writeFile(root, `${packageRoot}/ios/Looped.m`, "@implementation Looped - (void)edit {} @end\n");

    expect(await fingerprint(root, cache)).not.toBe(before);
  });

  test("a dependency's native folder is keyed by its name on disk", () => {
    const root = project({ "react-native-reanimated": "4.0.0" });
    writeFile(root, "node_modules/react-native-reanimated/package.json", '{"name":"react-native-reanimated"}');
    writeFile(root, "node_modules/react-native-reanimated/Common/cpp/Reanimated.cpp", "int reanimated = 1;\n");

    const keys = nativeFingerprint.nativeInputEntries(root, "ios").map(({ key }) => key);

    expect(keys).toContain("node_modules/react-native-reanimated/Common/cpp/Reanimated.cpp");
  });
  test("identical projects with different mtimes share one fingerprint", async () => {
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    const copies = [project({ "react-native-camera": "1.0.0" }), project({ "react-native-camera": "1.0.0" })];
    for (const root of copies) {
      writeFile(root, "ios/X.swift", "let edge = 1\n");
      writeFile(root, "node_modules/react-native-camera/ios/Camera.m", "@implementation Camera @end\n");
    }
    const past = new Date(Date.now() - 86_400_000);
    for (const relative of ["ios/X.swift", "ios/AppDelegate.swift", "node_modules/react-native-camera/ios/Camera.m"]) {
      fs.utimesSync(path.join(copies[1], relative), past, past);
    }

    expect(await fingerprint(copies[0], cache)).toBe(await fingerprint(copies[1], cache));
  });

  test("a same-size edit with a new mtime changes the fingerprint", async () => {
    const root = project();
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    const file = path.join(root, "ios", "AppDelegate.swift");
    const past = new Date(Date.now() - 86_400_000);
    fs.utimesSync(file, past, past);

    const before = await fingerprint(root, cache);
    fs.writeFileSync(file, "class AppDelegatf {}\n");
    const after = await fingerprint(root, cache);

    expect(fs.readFileSync(file).length).toBe("class AppDelegate {}\n".length);
    expect(after).not.toBe(before);
  });

  test("Gemfile.lock is a native input", async () => {
    const root = project();
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    writeFile(root, "Gemfile.lock", "cocoapods (1.15.0)\n");

    const before = await fingerprint(root, cache);
    writeFile(root, "Gemfile.lock", "cocoapods (1.16.2)\n");

    expect(await fingerprint(root, cache)).not.toBe(before);
  });

  test("a dependency's native code for one platform leaves the other platform's fingerprint alone", async () => {
    const root = project({ "react-native-codec": "1.0.0" });
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    const packageRoot = "node_modules/react-native-codec";
    writeFile(root, `${packageRoot}/package.json`, '{"name":"react-native-codec"}');
    writeFile(root, `${packageRoot}/ios/Codec.mm`, "@implementation Codec @end\n");
    writeFile(root, `${packageRoot}/android/src/main/Codec.kt`, "class Codec\n");

    const iosBefore = await fingerprint(root, cache, "ios");
    const androidBefore = await fingerprint(root, cache, "android");
    writeFile(root, `${packageRoot}/android/src/main/Codec.kt`, "class Codec { val edited = true }\n");
    writeFile(root, `${packageRoot}/common/external/android/arm64-v8a/libcodec.a`, "archive\n");
    const iosAfterAndroidEdit = await fingerprint(root, cache, "ios");
    const androidAfterAndroidEdit = await fingerprint(root, cache, "android");
    writeFile(root, `${packageRoot}/ios/Codec.mm`, "@implementation Codec - (void)edit {} @end\n");

    expect(iosAfterAndroidEdit).toBe(iosBefore);
    expect(androidAfterAndroidEdit).not.toBe(androidBefore);
    expect(await fingerprint(root, cache, "android")).toBe(androidAfterAndroidEdit);
    expect(await fingerprint(root, cache, "ios")).not.toBe(iosBefore);
  });

  test("Finder .DS_Store files leave the fingerprint alone", async () => {
    const root = project({ "react-native-codec": "1.0.0" });
    const cache = temporaryDirectory("fleet-fingerprint-cache-");
    writeFile(root, "node_modules/react-native-codec/package.json", '{"name":"react-native-codec"}');
    writeFile(root, "node_modules/react-native-codec/ios/Codec.mm", "@implementation Codec @end\n");

    const before = await fingerprint(root, cache);
    writeFile(root, "node_modules/react-native-codec/ios/.DS_Store", "finder\n");
    writeFile(root, "ios/.DS_Store", "finder\n");

    expect(await fingerprint(root, cache)).toBe(before);
  });

  async function buildStoredBeforeInstallDownloads() {
    const root = project({ "react-native-audio-api": "1.0.0" });
    const cache = { cacheDirectory: temporaryDirectory("fleet-build-cache-") };
    writeFile(root, "node_modules/react-native-audio-api/package.json", '{"name":"react-native-audio-api"}');
    writeFile(root, "node_modules/react-native-audio-api/ios/AudioAPI.mm", "@implementation AudioAPI @end\n");
    const inputsBeforeBuild = await provider.calculateFingerprintInputs(
      { platform: "ios", projectRoot: root, runOptions: { configuration: "Debug" }, fingerprintHash: "unused" },
      cache,
    );
    const context = {
      platform: "ios",
      projectRoot: root,
      runOptions: { configuration: "Debug" },
      fingerprintHash: inputsBeforeBuild.fingerprint,
    };
    const builtApp = path.join(temporaryDirectory("fleet-build-output-"), "Example.app");
    writeFile(builtApp, "Example", "binary");
    await provider.uploadBuildCache({ ...context, buildPath: builtApp }, cache);
    return { root, cache, context, inputsBeforeBuild };
  }

  function cachedAt(context: CacheContext, fingerprintHash: string, cache: CacheOptions) {
    return provider._testing.cachedApp(provider._testing.entryDirectory({ ...context, fingerprintHash }, cache));
  }

  test("a build that only adds files inside a dependency is reused at the fingerprint it leaves behind", async () => {
    const { root, cache, context, inputsBeforeBuild } = await buildStoredBeforeInstallDownloads();
    writeFile(root, "node_modules/react-native-audio-api/ios/xcframeworks/libogg.xcframework/Info.plist", "<plist/>\n");

    const recorded = await provider.recordBuildCreatedFiles(context, inputsBeforeBuild, cache);
    const fingerprintAfterBuild = await fingerprint(root, cache.cacheDirectory);

    expect(fingerprintAfterBuild).not.toBe(inputsBeforeBuild.fingerprint);
    expect(recorded).toBe(fingerprintAfterBuild);
    expect(cachedAt(context, fingerprintAfterBuild, cache)).toBe(
      cachedAt(context, inputsBeforeBuild.fingerprint, cache),
    );
  });

  test("a build during which an existing native file changed is not reused at the new fingerprint", async () => {
    const { root, cache, context, inputsBeforeBuild } = await buildStoredBeforeInstallDownloads();
    writeFile(root, "node_modules/react-native-audio-api/ios/xcframeworks/libogg.xcframework/Info.plist", "<plist/>\n");
    writeFile(root, "node_modules/react-native-audio-api/ios/AudioAPI.mm", "@implementation AudioAPI - (void)edit {} @end\n");

    const recorded = await provider.recordBuildCreatedFiles(context, inputsBeforeBuild, cache);

    expect(recorded).toBeNull();
    expect(cachedAt(context, await fingerprint(root, cache.cacheDirectory), cache)).toBeNull();
  });

  test("a native file added outside node_modules during a build is not reused at the new fingerprint", async () => {
    const { root, cache, context, inputsBeforeBuild } = await buildStoredBeforeInstallDownloads();
    writeFile(root, "ios/Generated.swift", "let generated = true\n");

    const recorded = await provider.recordBuildCreatedFiles(context, inputsBeforeBuild, cache);

    expect(recorded).toBeNull();
    expect(cachedAt(context, await fingerprint(root, cache.cacheDirectory), cache)).toBeNull();
  });
});

describe("forced native rebuilds", () => {
  test("a rebuild claims the build lock while an artifact exists, and its upload replaces the artifact", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-cache-force-test-"));
    temporaryRoots.push(root);
    const context = {
      platform: "ios",
      fingerprintHash: "forced",
      projectRoot: "/project",
      runOptions: { configuration: "Debug" },
    };
    const publish = async (binary: string) => {
      const sourceApp = path.join(root, "source", binary, "Example.app");
      fs.mkdirSync(sourceApp, { recursive: true });
      fs.writeFileSync(path.join(sourceApp, "Example"), binary);
      await provider.uploadBuildCache({ ...context, buildPath: sourceApp }, { cacheDirectory: root });
    };
    await publish("old");
    const entry = provider._testing.entryDirectory(context, { cacheDirectory: root });

    const claimed = await provider.resolveBuildCache(context, { cacheDirectory: root, rebuild: true });
    const lockHeld = fs.existsSync(path.join(entry, "build.lock"));
    await publish("new");
    const hit = await provider.resolveBuildCache(context, { cacheDirectory: root });

    expect(claimed).toBeNull();
    expect(lockHeld).toBe(true);
    expect(fs.readFileSync(path.join(hit!, "Example"), "utf8")).toBe("new");
    expect(fs.existsSync(path.join(entry, "build.lock"))).toBe(false);
  });
});

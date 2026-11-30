import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

const provider = require("../src/local-build-cache.cjs") as {
  calculateFingerprintHash: (context: CacheContext) => Promise<string>;
  resolveBuildCache: (context: CacheContext, options: CacheOptions) => Promise<string | null>;
  uploadBuildCache: (context: CacheContext, options: CacheOptions) => Promise<void>;
  _testing: {
    entryDirectory: (context: CacheContext, options: CacheOptions) => string;
    cachedApp: (entry: string) => string | null;
  };
};

type CacheContext = {
  platform: string;
  fingerprintHash: string;
  projectRoot: string;
  runOptions: { configuration: string };
  buildPath?: string;
};

type CacheOptions = { cacheDirectory: string; waitTimeoutMs?: number; maxCacheGb?: number };

const temporaryRoots: string[] = [];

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

    const before = await provider.calculateFingerprintHash(context);
    fs.writeFileSync(path.join(root, "App.tsx"), "export default 'two';\n");
    fs.writeFileSync(
      path.join(root, "package.json"),
      '{"scripts":{"fleet":"bun tools/sim-fleet/server.ts"},"dependencies":{"expo":"54.0.0"}}\n',
    );
    const previousEnvironment = process.env.APP_ENVIRONMENT;
    process.env.APP_ENVIRONMENT = "staging";
    const after = await provider.calculateFingerprintHash(context);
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

    const before = await provider.calculateFingerprintHash(context);
    fs.writeFileSync(
      path.join(root, "package.json"),
      '{"dependencies":{"expo":"54.0.0","react-native-camera":"1.0.0"}}\n',
    );
    const after = await provider.calculateFingerprintHash(context);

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

    const debug = await provider.calculateFingerprintHash({
      ...base,
      runOptions: { configuration: "Debug" },
    });
    const release = await provider.calculateFingerprintHash({
      ...base,
      runOptions: { configuration: "Release" },
    });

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

    const before = await provider.calculateFingerprintHash(context);
    fs.writeFileSync(path.join(root, "app.config.js"), "module.exports={expo:{scheme:'two'}};\n");
    const after = await provider.calculateFingerprintHash(context);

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

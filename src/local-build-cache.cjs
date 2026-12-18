const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  calculateNativeFingerprint,
  calculateNativeInputs,
  onlyAddsDependencyFiles,
  readProjectConfig,
  xcodeIdentity,
} = require("./native-fingerprint.cjs");

const CACHES_ROOT = path.join(os.homedir(), "Library", "Caches");
const DEFAULT_CACHE_DIRECTORY = path.join(CACHES_ROOT, "Sim Fleet", "native");
const GIGABYTE = 1024 ** 3;
const ALIAS_FILE = "alias.json";
const DEFAULT_MAX_CACHE_GB = 20;

// Each project keeps its artifacts under its own cache directory so two apps
// never share a fingerprint namespace.
function projectCacheDirectory(projectRoot) {
  const config = projectRoot ? readProjectConfig(projectRoot) : null;
  if (!config) return DEFAULT_CACHE_DIRECTORY;
  const name = config.cacheDirectoryName || `${config.projectName} Sim Fleet`;
  return path.join(CACHES_ROOT, name, "native");
}

function safeSegment(value) {
  return String(value || "default")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .slice(0, 80);
}

function cacheRoot(context, options = {}) {
  return options.cacheDirectory
    ? path.resolve(options.cacheDirectory.replace(/^~(?=$|\/)/, os.homedir()))
    : projectCacheDirectory(context.projectRoot);
}

function entryDirectory(context, options = {}) {
  const root = cacheRoot(context, options);
  const configuration = context.runOptions?.configuration || "Debug";
  const toolchain = crypto
    .createHash("sha1")
    .update(`${process.arch}\n${xcodeIdentity(context.runOptions?.developerDirectory)}`)
    .digest("hex")
    .slice(0, 12);
  return path.join(
    root,
    safeSegment(context.platform),
    safeSegment(configuration),
    toolchain,
    safeSegment(context.fingerprintHash)
  );
}

function memoPathFor(context, options) {
  return path.join(cacheRoot(context, options), "fingerprint-memo.json");
}

async function calculateFingerprintHash(context, options = {}) {
  return calculateNativeFingerprint({ ...context, memoPath: memoPathFor(context, options) });
}

async function calculateFingerprintInputs(context, options = {}) {
  return calculateNativeInputs({ ...context, memoPath: memoPathFor(context, options) });
}

function isNativeArtifact(artifactPath) {
  const stat = fs.statSync(artifactPath, { throwIfNoEntry: false });
  if (!stat) return false;
  if (artifactPath.endsWith(".app")) return stat.isDirectory();
  return artifactPath.endsWith(".apk") && stat.isFile();
}

function ownArtifact(entry) {
  try {
    const metadata = JSON.parse(fs.readFileSync(path.join(entry, "artifact.json"), "utf8"));
    const appPath = path.join(entry, metadata.appDirectory);
    if (!isNativeArtifact(appPath)) return null;
    markUsed(entry);
    return appPath;
  } catch {
    return null;
  }
}

function aliasedArtifact(entry) {
  try {
    const { fingerprint } = JSON.parse(fs.readFileSync(path.join(entry, ALIAS_FILE), "utf8"));
    const appPath = ownArtifact(path.join(path.dirname(entry), safeSegment(fingerprint)));
    if (appPath) markUsed(entry);
    return appPath;
  } catch {
    return null;
  }
}

function cachedApp(entry) {
  return ownArtifact(entry) ?? aliasedArtifact(entry);
}

function markUsed(entry) {
  const now = new Date();
  try {
    fs.utimesSync(entry, now, now);
  } catch {}
}

function childDirectories(directory) {
  try {
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((child) => child.isDirectory())
      .map((child) => path.join(directory, child.name));
  } catch {
    return [];
  }
}

function diskBytes(target) {
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory()) return stat.blocks * 512;
  return fs
    .readdirSync(target)
    .reduce((total, child) => total + diskBytes(path.join(target, child)), 0);
}

function entryBytes(entry) {
  const metadataPath = path.join(entry, "artifact.json");
  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
  } catch {
    return diskBytes(entry);
  }
  if (typeof metadata.bytes === "number") return metadata.bytes;
  metadata.bytes = diskBytes(entry);
  fs.writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
  return metadata.bytes;
}

function cacheEntries(root) {
  const entryDepth = ["platform", "configuration", "toolchain", "fingerprint"].length;
  let directories = [root];
  for (let depth = 0; depth < entryDepth; depth++) directories = directories.flatMap(childDirectories);
  return directories.map((entry) => ({
    entry,
    bytes: entryBytes(entry),
    lastUsedMs: fs.statSync(entry).mtimeMs,
  }));
}

function removeEmptyParents(entry, root) {
  for (let directory = path.dirname(entry); directory.startsWith(`${root}${path.sep}`); directory = path.dirname(directory)) {
    try {
      fs.rmdirSync(directory);
    } catch {
      return;
    }
  }
}

function evictLeastRecentlyUsed(root, maxBytes, newestEntry) {
  const entries = cacheEntries(root);
  let totalBytes = entries.reduce((sum, { bytes }) => sum + bytes, 0);
  const evictable = entries
    .filter(({ entry }) => entry !== newestEntry && !fs.existsSync(path.join(entry, "build.lock")))
    .sort((left, right) => left.lastUsedMs - right.lastUsedMs);
  const evicted = [];
  for (const { entry, bytes } of evictable) {
    if (totalBytes <= maxBytes) break;
    fs.rmSync(entry, { recursive: true, force: true });
    removeEmptyParents(entry, root);
    totalBytes -= bytes;
    evicted.push(entry);
  }
  return evicted;
}

function maxCacheGb(options) {
  return Number(options.maxCacheGb ?? process.env.SIM_FLEET_NATIVE_CACHE_MAX_GB ?? DEFAULT_MAX_CACHE_GB);
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function claimOrWait(entry, waitTimeoutMs, rebuild) {
  fs.mkdirSync(entry, { recursive: true });
  const lockPath = path.join(entry, "build.lock");
  const deadline = Date.now() + waitTimeoutMs;
  for (;;) {
    const hit = rebuild ? null : cachedApp(entry);
    if (hit) return hit;
    try {
      const handle = fs.openSync(lockPath, "wx");
      fs.writeFileSync(handle, `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`);
      fs.closeSync(handle);
      return null;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }

    let ownerPid = 0;
    try {
      ownerPid = Number(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid);
    } catch {
      // A partially written or stale lock is treated as abandoned.
    }
    if (!ownerPid || !processAlive(ownerPid)) {
      fs.rmSync(lockPath, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for native build cache owner PID ${ownerPid}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function resolveBuildCache(context, options = {}) {
  return claimOrWait(
    entryDirectory(context, options),
    options.waitTimeoutMs || 15 * 60 * 1000,
    options.rebuild === true
  );
}

async function uploadBuildCache(context, options = {}) {
  const entry = entryDirectory(context, options);
  const lockPath = path.join(entry, "build.lock");
  const appName = path.basename(context.buildPath);
  if (!isNativeArtifact(context.buildPath)) {
    throw new Error(`Expected an iOS .app bundle or Android .apk, received ${context.buildPath}`);
  }

  fs.mkdirSync(entry, { recursive: true });
  const temporaryPath = path.join(entry, `${appName}.uploading-${process.pid}`);
  const finalPath = path.join(entry, appName);
  try {
    fs.rmSync(temporaryPath, { recursive: true, force: true });
    fs.cpSync(context.buildPath, temporaryPath, { recursive: true });
    fs.rmSync(finalPath, { recursive: true, force: true });
    fs.renameSync(temporaryPath, finalPath);
    fs.writeFileSync(
      path.join(entry, "artifact.json"),
      `${JSON.stringify(
        {
          appDirectory: appName,
          createdAt: new Date().toISOString(),
          bytes: diskBytes(finalPath),
          sourceProject: context.projectRoot,
        },
        null,
        2
      )}\n`
    );
    fs.rmSync(path.join(entry, ALIAS_FILE), { force: true });
  } finally {
    fs.rmSync(temporaryPath, { recursive: true, force: true });
    fs.rmSync(lockPath, { force: true });
  }
  const capGb = maxCacheGb(options);
  if (capGb > 0) evictLeastRecentlyUsed(cacheRoot(context, options), capGb * GIGABYTE, entry);
}

// After a build, the fingerprint may differ only because the build added files
// inside dependencies. The cache then answers that fingerprint with the build
// it just stored, so the next ensure in this worktree does not rebuild.
async function recordBuildCreatedFiles(context, inputsBeforeBuild, options = {}) {
  if (inputsBeforeBuild.fingerprint !== context.fingerprintHash) return null;
  const inputsAfterBuild = await calculateFingerprintInputs(context, options);
  if (inputsAfterBuild.fingerprint === context.fingerprintHash) return null;
  if (!onlyAddsDependencyFiles(inputsBeforeBuild.digests, inputsAfterBuild.digests)) return null;
  const aliasEntry = entryDirectory({ ...context, fingerprintHash: inputsAfterBuild.fingerprint }, options);
  if (ownArtifact(aliasEntry)) return inputsAfterBuild.fingerprint;
  fs.mkdirSync(aliasEntry, { recursive: true });
  const temporaryPath = path.join(aliasEntry, `${ALIAS_FILE}.${process.pid}`);
  fs.writeFileSync(temporaryPath, `${JSON.stringify({ fingerprint: context.fingerprintHash })}\n`);
  fs.renameSync(temporaryPath, path.join(aliasEntry, ALIAS_FILE));
  return inputsAfterBuild.fingerprint;
}

function releaseBuildCache(context, options = {}) {
  const lockPath = path.join(entryDirectory(context, options), "build.lock");
  try {
    const owner = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (Number(owner.pid) === process.pid) fs.rmSync(lockPath, { force: true });
  } catch {
    // Missing and malformed locks are already effectively released.
  }
}

module.exports = {
  calculateFingerprintHash,
  calculateFingerprintInputs,
  recordBuildCreatedFiles,
  resolveBuildCache,
  uploadBuildCache,
  releaseBuildCache,
  _testing: {
    DEFAULT_CACHE_DIRECTORY,
    cachedApp,
    entryDirectory,
    calculateNativeFingerprint,
  },
};

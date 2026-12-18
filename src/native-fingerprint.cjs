const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { environmentWithoutGitOverrides, mainCheckoutFor } = require("./git-checkout.cjs");

const DEFAULT_ROOT_FILES = [
  "app.config.js",
  "app.json",
  "package.json",
  "bun.lock",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Gemfile.lock",
  "react-native.config.js",
  "google-services.json",
  ".sim-fleet/project.json",
];
const DEFAULT_SOURCE_DIRECTORIES = ["plugins", "patches", "firebase"];
const PROJECT_CONFIG_FILE = ".sim-fleet/project.json";
const BUILD_OUTPUT_DIRECTORIES = ["build", "Pods", ".gradle", ".cxx", "node_modules"];
const DEPENDENCY_NATIVE_DIRECTORIES = ["ios", "android", "cpp", "common", "apple"];
const REACT_NATIVE_NATIVE_DIRECTORIES = ["React", "ReactCommon", "ReactAndroid", "ReactApple", "Libraries"];
const JAVASCRIPT_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".flow", ".map", ".md"]);
const MEMO_ENTRY_LIMIT = 100_000;
const DEFAULT_EXPO_LOCAL_MODULES_DIRECTORY = "modules";
const LOCAL_MODULE_MANIFESTS = ["expo-module.config.json", "package.json"];

// The project config is usually kept out of git, so a linked worktree reads
// its main checkout's copy and shares that checkout's cache and inputs.
function projectConfigPath(projectRoot) {
  const own = path.join(projectRoot, PROJECT_CONFIG_FILE);
  if (isFile(own)) return own;
  const main = mainCheckoutFor(projectRoot);
  const shared = main ? path.join(main, PROJECT_CONFIG_FILE) : null;
  return shared && isFile(shared) ? shared : null;
}

function readProjectConfig(projectRoot) {
  const configPath = projectConfigPath(projectRoot);
  if (!configPath) return null;
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return null;
  }
}

// Inputs are declared by the project so the package carries no app-specific
// paths (for example, a vendored native SDK checked into the repository).
function fingerprintInputs(projectRoot) {
  const declared = readProjectConfig(projectRoot)?.nativeFingerprint || {};
  return {
    rootFiles: declared.rootFiles || DEFAULT_ROOT_FILES,
    sourceDirectories: declared.sourceDirectories || DEFAULT_SOURCE_DIRECTORIES,
    localNativeDirectories: declared.localNativeDirectories || [],
    localNativeFiles: declared.localNativeFiles || [],
  };
}

function xcodeIdentity(developerDirectory) {
  const env = developerDirectory ? { ...process.env, DEVELOPER_DIR: developerDirectory } : process.env;
  try {
    return execFileSync("xcodebuild", ["-version"], { encoding: "utf8", env }).trim();
  } catch {
    return "xcode-unknown";
  }
}

function platformFiles(projectRoot, platform) {
  const directory = platform === "ios" ? "ios" : "android";
  try {
    return execFileSync(
      "git",
      ["-C", projectRoot, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", directory],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: environmentWithoutGitOverrides() }
    )
      .split("\0")
      .filter(Boolean);
  } catch {
    return walkFiles(projectRoot, directory);
  }
}

function isFile(absolute) {
  return fs.statSync(absolute, { throwIfNoEntry: false })?.isFile() ?? false;
}

function walkFiles(root, relativeDirectory) {
  const files = [];
  const visit = (relative) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : 1))) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        if (!BUILD_OUTPUT_DIRECTORIES.includes(entry.name)) visit(child);
      } else if (entry.isFile() || (entry.isSymbolicLink() && isFile(path.join(root, child)))) {
        files.push(child);
      }
    }
  };
  visit(relativeDirectory);
  return files;
}

function nativeInputFiles(projectRoot, platform, inputs = fingerprintInputs(projectRoot)) {
  const candidates = [
    ...inputs.rootFiles,
    ...inputs.localNativeFiles,
    ...inputs.sourceDirectories.flatMap((directory) => walkFiles(projectRoot, directory)),
    ...inputs.localNativeDirectories.flatMap((directory) => walkFiles(projectRoot, directory)),
    ...platformFiles(projectRoot, platform),
  ];
  return [...new Set(candidates)].filter((relative) => isFile(path.join(projectRoot, relative))).sort();
}

function sharedProjectConfigEntry(projectRoot, projectFiles, inputs) {
  if (projectFiles.includes(PROJECT_CONFIG_FILE)) return [];
  if (!inputs.rootFiles.includes(PROJECT_CONFIG_FILE)) return [];
  const shared = projectConfigPath(projectRoot);
  return shared ? [{ key: PROJECT_CONFIG_FILE, absolute: shared }] : [];
}

function dependencyNames(projectRoot) {
  const manifest = readManifest(projectRoot);
  return [
    ...new Set([...Object.keys(manifest.dependencies || {}), ...Object.keys(manifest.devDependencies || {})]),
  ];
}

function matchesAnchoredPattern(relative, pattern) {
  return (
    relative === pattern ||
    relative.startsWith(`${pattern}/`) ||
    path.matchesGlob(relative, pattern) ||
    path.matchesGlob(relative, `${pattern}/**`)
  );
}

// npm matches `files` case-insensitively, and a pattern without a slash at any depth.
function matchesFilesPattern(relative, pattern) {
  const normalized = pattern
    .toLowerCase()
    .replace(/^\.?\//, "")
    .replace(/(\/\*\*)?\/*$/, "");
  if (normalized === "" || normalized === ".") return true;
  const lowerRelative = relative.toLowerCase();
  if (normalized.includes("/")) return matchesAnchoredPattern(lowerRelative, normalized);
  const segments = lowerRelative.split("/");
  return segments.some((_, index) => matchesAnchoredPattern(segments.slice(index).join("/"), normalized));
}

// Install and pod prepare scripts can download binaries into a package during
// the first build, so only the files a package publishes count.
function publishedFileFilter(packageRoot) {
  const isInstalledPackage = packageRoot.split(path.sep).includes("node_modules");
  let files;
  try {
    files = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")).files;
  } catch {
    files = undefined;
  }
  const isReadableFilesList =
    Array.isArray(files) && files.every((pattern) => typeof pattern === "string");
  if (!isInstalledPackage || !isReadableFilesList || typeof path.matchesGlob !== "function") {
    return () => true;
  }
  return (relative) => {
    const posixRelative = relative.split(path.sep).join("/");
    let published = false;
    for (const pattern of files) {
      const excluded = pattern.startsWith("!");
      if (matchesFilesPattern(posixRelative, excluded ? pattern.slice(1) : pattern)) published = !excluded;
    }
    return published;
  };
}

function isDirectoryEntry(root, entry) {
  if (entry.isDirectory()) return true;
  return (
    entry.isSymbolicLink() &&
    (fs.statSync(path.join(root, entry.name), { throwIfNoEntry: false })?.isDirectory() ?? false)
  );
}

function directoriesAsNamedOnDisk(root, entries, wantedNames) {
  const wanted = new Set(wantedNames.map((name) => name.toLowerCase()));
  return entries
    .filter((entry) => wanted.has(entry.name.toLowerCase()) && isDirectoryEntry(root, entry))
    .map((entry) => entry.name)
    .sort();
}

function dependencyNativeFiles(projectRoot, name) {
  let packageRoot;
  try {
    packageRoot = fs.realpathSync(path.join(projectRoot, "node_modules", name));
    const entries = fs.readdirSync(packageRoot, { withFileTypes: true });
    const podspecs = entries.map((entry) => entry.name).filter((entryName) => entryName.endsWith(".podspec"));
    const directories = directoriesAsNamedOnDisk(
      packageRoot,
      entries,
      name === "react-native"
        ? [...DEPENDENCY_NATIVE_DIRECTORIES, ...REACT_NATIVE_NATIVE_DIRECTORIES]
        : DEPENDENCY_NATIVE_DIRECTORIES
    );
    const isPublished = publishedFileFilter(packageRoot);
    return [...podspecs, ...directories.flatMap((directory) => walkFiles(packageRoot, directory))]
      .filter((relative) => !JAVASCRIPT_EXTENSIONS.has(path.extname(relative)) && isPublished(relative))
      .map((relative) => ({
        key: path.join("node_modules", name, relative),
        absolute: path.join(packageRoot, relative),
      }));
  } catch {
    return [];
  }
}

function readManifest(projectRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"));
  } catch {
    return {};
  }
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function expoLocalModulesDirectories(projectRoot, platform) {
  const autolinking = readManifest(projectRoot).expo?.autolinking || {};
  const platformKeys = platform === "ios" ? ["ios", "apple"] : ["android"];
  const configured = [
    autolinking.nativeModulesDir,
    ...platformKeys.map((key) => autolinking[key]?.nativeModulesDir),
  ].filter((directory) => typeof directory === "string");
  const directories = configured.length ? configured : [DEFAULT_EXPO_LOCAL_MODULES_DIRECTORY];
  return [
    ...new Set(
      directories
        .map((directory) => path.resolve(projectRoot, directory))
        .filter((absolute) => isInside(projectRoot, absolute))
        .map((absolute) => path.relative(projectRoot, absolute))
    ),
  ];
}

function localModuleNativeFiles(projectRoot, moduleDirectory) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(projectRoot, moduleDirectory));
  } catch {
    return [];
  }
  const rootFiles = entries
    .filter((entry) => entry.endsWith(".podspec") || LOCAL_MODULE_MANIFESTS.includes(entry))
    .map((entry) => path.join(moduleDirectory, entry));
  const nativeFiles = DEPENDENCY_NATIVE_DIRECTORIES.flatMap((directory) =>
    walkFiles(projectRoot, path.join(moduleDirectory, directory))
  ).filter((relative) => !JAVASCRIPT_EXTENSIONS.has(path.extname(relative)));
  return [...rootFiles, ...nativeFiles];
}

function expoLocalModuleFiles(projectRoot, platform) {
  return expoLocalModulesDirectories(projectRoot, platform).flatMap((modulesDirectory) => {
    let modules;
    try {
      modules = fs.readdirSync(path.join(projectRoot, modulesDirectory), { withFileTypes: true });
    } catch {
      return [];
    }
    return modules
      .filter((entry) => entry.isDirectory() && !BUILD_OUTPUT_DIRECTORIES.includes(entry.name))
      .flatMap((entry) => localModuleNativeFiles(projectRoot, path.join(modulesDirectory, entry.name)));
  });
}

function nativeInputEntries(projectRoot, platform) {
  const inputs = fingerprintInputs(projectRoot);
  const projectFiles = [
    ...new Set([...nativeInputFiles(projectRoot, platform, inputs), ...expoLocalModuleFiles(projectRoot, platform)]),
  ];
  const projectEntries = [
    ...projectFiles.map((relative) => ({ key: relative, absolute: path.join(projectRoot, relative) })),
    ...sharedProjectConfigEntry(projectRoot, projectFiles, inputs),
  ];
  const dependencyEntries = dependencyNames(projectRoot).flatMap((name) =>
    dependencyNativeFiles(projectRoot, name)
  );
  return [...projectEntries, ...dependencyEntries]
    .map((entry) => ({ ...entry, key: entry.key.replaceAll(path.sep, "/") }))
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

function readMemo(memoPath) {
  try {
    return new Map(Object.entries(JSON.parse(fs.readFileSync(memoPath, "utf8"))));
  } catch {
    return new Map();
  }
}

function writeMemo(memoPath, memo, used) {
  const unused = [...memo].filter(([key]) => !used.has(key));
  const room = Math.max(0, MEMO_ENTRY_LIMIT - used.size);
  const kept = [...unused.slice(Math.max(0, unused.length - room)), ...used];
  const temporaryPath = `${memoPath}.${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(memoPath), { recursive: true });
    fs.writeFileSync(temporaryPath, JSON.stringify(Object.fromEntries(kept)));
    fs.renameSync(temporaryPath, memoPath);
  } catch {
    fs.rmSync(temporaryPath, { force: true });
  }
}

function sha256(contents) {
  return crypto.createHash("sha256").update(contents).digest("hex");
}

function contentHasher(memoPath) {
  const memo = memoPath ? readMemo(memoPath) : new Map();
  const used = new Map();
  let computed = false;
  return {
    hash(absolute) {
      const stat = fs.statSync(absolute, { bigint: true });
      const memoKey = `${fs.realpathSync.native(absolute)}\0${stat.ino}\0${stat.size}\0${stat.mtimeNs}`;
      let digest = memo.get(memoKey);
      if (!digest) {
        digest = sha256(fs.readFileSync(absolute));
        computed = true;
      }
      used.set(memoKey, digest);
      return digest;
    },
    save() {
      if (memoPath && computed) writeMemo(memoPath, memo, used);
    },
  };
}

function reducedInputContents(relative, absolute) {
  if (relative === PROJECT_CONFIG_FILE) {
    // Only the native identity contract shapes the binary; orchestration
    // settings (ports, Metro env, worktree overlay) must not bust the cache.
    const config = JSON.parse(fs.readFileSync(absolute, "utf8"));
    return Buffer.from(
      JSON.stringify({
        projectName: config.projectName,
        nativeAuth: config.nativeAuth,
        nativeShells: config.nativeShells,
      })
    );
  }
  if (relative !== "package.json") return null;
  const manifest = JSON.parse(fs.readFileSync(absolute, "utf8"));
  // Package-manager scripts and descriptive metadata cannot affect the native
  // shell. Dependency declarations can, so keep every dependency section and
  // the Expo package configuration while allowing fleet scripts to differ.
  return Buffer.from(
    JSON.stringify({
      name: manifest.name,
      version: manifest.version,
      dependencies: manifest.dependencies,
      devDependencies: manifest.devDependencies,
      peerDependencies: manifest.peerDependencies,
      optionalDependencies: manifest.optionalDependencies,
      expo: manifest.expo,
    })
  );
}

function calculateNativeFingerprint({ projectRoot, platform, runOptions = {}, memoPath }) {
  const hash = crypto.createHash("sha256");
  const configuration = runOptions.configuration || runOptions.variant || "Debug";
  const contents = contentHasher(memoPath);
  hash.update(`sim-fleet-native-v2\0${platform}\0${configuration}\0${process.arch}\0${xcodeIdentity(runOptions.developerDirectory)}\0`);
  for (const { key, absolute } of nativeInputEntries(projectRoot, platform)) {
    const reduced = reducedInputContents(key, absolute);
    hash.update(key);
    hash.update("\0");
    hash.update(reduced ? sha256(reduced) : contents.hash(absolute));
    hash.update("\0");
  }
  contents.save();
  return hash.digest("hex");
}

module.exports = {
  calculateNativeFingerprint,
  nativeInputEntries,
  nativeInputFiles,
  readProjectConfig,
  xcodeIdentity,
};

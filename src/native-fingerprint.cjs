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
const DEPENDENCY_NATIVE_DIRECTORIES = {
  ios: ["ios", "apple", "cpp", "common"],
  android: ["android", "cpp", "common"],
};
const REACT_NATIVE_NATIVE_DIRECTORIES = {
  ios: ["React", "ReactApple", "ReactCommon", "Libraries"],
  android: ["ReactAndroid", "ReactCommon", "Libraries"],
};
const OTHER_PLATFORM_DIRECTORIES = {
  ios: ["android"],
  android: ["ios", "apple"],
};
const IGNORED_FILE_NAMES = new Set([".DS_Store"]);
const JAVASCRIPT_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".flow", ".map", ".md"]);
const MEMO_ENTRY_LIMIT = 100_000;
const DEFAULT_EXPO_LOCAL_MODULES_DIRECTORY = "modules";
const LOCAL_MODULE_MANIFESTS = ["expo-module.config.json", "package.json"];

// Like resolveProjectRoot in config.ts, a linked worktree uses its main
// checkout's project config, so both share one cache and one set of inputs.
function projectConfigPath(projectRoot) {
  const main = mainCheckoutFor(projectRoot);
  const shared = main ? path.join(main, PROJECT_CONFIG_FILE) : null;
  if (shared && isFile(shared)) return shared;
  const own = path.join(projectRoot, PROJECT_CONFIG_FILE);
  return isFile(own) ? own : null;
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
      .filter((relative) => relative && !IGNORED_FILE_NAMES.has(path.basename(relative)));
  } catch {
    return walkFiles(projectRoot, directory);
  }
}

function isFile(absolute) {
  return fs.statSync(absolute, { throwIfNoEntry: false })?.isFile() ?? false;
}

function walkFiles(root, relativeDirectory, skippedDirectoryNames = []) {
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
        if (!BUILD_OUTPUT_DIRECTORIES.includes(entry.name) && !skippedDirectoryNames.includes(entry.name)) {
          visit(child);
        }
      } else if (IGNORED_FILE_NAMES.has(entry.name)) {
        continue;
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

function projectConfigEntry(projectRoot, inputs) {
  if (!inputs.rootFiles.includes(PROJECT_CONFIG_FILE)) return [];
  const configPath = projectConfigPath(projectRoot);
  return configPath ? [{ key: PROJECT_CONFIG_FILE, absolute: configPath }] : [];
}

function dependencyNames(projectRoot) {
  const manifest = readManifest(projectRoot);
  return [
    ...new Set([...Object.keys(manifest.dependencies || {}), ...Object.keys(manifest.devDependencies || {})]),
  ];
}

function directoriesAsNamedOnDisk(root, entryNames, wantedNames) {
  const wanted = new Set(wantedNames.map((name) => name.toLowerCase()));
  return entryNames
    .filter((entryName) => wanted.has(entryName.toLowerCase()))
    .filter((entryName) => {
      try {
        return fs.statSync(path.join(root, entryName), { throwIfNoEntry: false })?.isDirectory() ?? false;
      } catch {
        return false;
      }
    })
    .sort();
}

function dependencyNativeFiles(projectRoot, platform, name) {
  let packageRoot;
  try {
    packageRoot = fs.realpathSync(path.join(projectRoot, "node_modules", name));
    const entryNames = fs.readdirSync(packageRoot);
    const podspecs = entryNames.filter((entryName) => entryName.endsWith(".podspec"));
    const directories = directoriesAsNamedOnDisk(
      packageRoot,
      entryNames,
      name === "react-native"
        ? [...DEPENDENCY_NATIVE_DIRECTORIES[platform], ...REACT_NATIVE_NATIVE_DIRECTORIES[platform]]
        : DEPENDENCY_NATIVE_DIRECTORIES[platform]
    );
    return [
      ...podspecs,
      ...directories.flatMap((directory) => walkFiles(packageRoot, directory, OTHER_PLATFORM_DIRECTORIES[platform])),
    ]
      .filter((relative) => !JAVASCRIPT_EXTENSIONS.has(path.extname(relative)))
      .map((relative) => ({
        key: path.join("node_modules", name, relative),
        absolute: path.join(packageRoot, relative),
      }));
  } catch {
    return [];
  }
}

function readManifest(directory) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
    return manifest !== null && typeof manifest === "object" ? manifest : {};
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

function localModuleNativeFiles(projectRoot, platform, moduleDirectory) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(projectRoot, moduleDirectory));
  } catch {
    return [];
  }
  const rootFiles = entries
    .filter((entry) => entry.endsWith(".podspec") || LOCAL_MODULE_MANIFESTS.includes(entry))
    .map((entry) => path.join(moduleDirectory, entry));
  const nativeFiles = DEPENDENCY_NATIVE_DIRECTORIES[platform].flatMap((directory) =>
    walkFiles(projectRoot, path.join(moduleDirectory, directory), OTHER_PLATFORM_DIRECTORIES[platform])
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
      .flatMap((entry) => localModuleNativeFiles(projectRoot, platform, path.join(modulesDirectory, entry.name)));
  });
}

function nativeInputEntries(projectRoot, platform) {
  const inputs = fingerprintInputs(projectRoot);
  const projectFiles = [
    ...new Set([...nativeInputFiles(projectRoot, platform, inputs), ...expoLocalModuleFiles(projectRoot, platform)]),
  ];
  const projectEntries = [
    ...projectFiles
      .filter((relative) => relative !== PROJECT_CONFIG_FILE)
      .map((relative) => ({ key: relative, absolute: path.join(projectRoot, relative) })),
    ...projectConfigEntry(projectRoot, inputs),
  ];
  const dependencyEntries = dependencyNames(projectRoot).flatMap((name) =>
    dependencyNativeFiles(projectRoot, platform, name)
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

function calculateNativeInputs({ projectRoot, platform, runOptions = {}, memoPath }) {
  const hash = crypto.createHash("sha256");
  const configuration = runOptions.configuration || runOptions.variant || "Debug";
  const contents = contentHasher(memoPath);
  const digests = {};
  hash.update(`sim-fleet-native-v2\0${platform}\0${configuration}\0${process.arch}\0${xcodeIdentity(runOptions.developerDirectory)}\0`);
  for (const { key, absolute } of nativeInputEntries(projectRoot, platform)) {
    const reduced = reducedInputContents(key, absolute);
    const digest = reduced ? sha256(reduced) : contents.hash(absolute);
    digests[key] = digest;
    hash.update(key);
    hash.update("\0");
    hash.update(digest);
    hash.update("\0");
  }
  contents.save();
  return { fingerprint: hash.digest("hex"), digests };
}

function calculateNativeFingerprint(options) {
  return calculateNativeInputs(options).fingerprint;
}

// A build may only add files inside dependencies (pod prepare scripts and
// downloads); any change to an input that existed before means an edit.
function onlyAddsDependencyFiles(digestsBefore, digestsAfter) {
  for (const [key, digest] of Object.entries(digestsBefore)) {
    if (digestsAfter[key] !== digest) return false;
  }
  return Object.keys(digestsAfter)
    .filter((key) => !(key in digestsBefore))
    .every((key) => key.startsWith("node_modules/"));
}

module.exports = {
  calculateNativeFingerprint,
  calculateNativeInputs,
  onlyAddsDependencyFiles,
  nativeInputEntries,
  nativeInputFiles,
  readProjectConfig,
  xcodeIdentity,
};

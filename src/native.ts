import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { androidPackageInstalled, installApk, installedApkMatches } from "./android";
import { FLEET_CONFIG, type AppEnvironment, type BuildMode } from "./config";
import type { Project } from "./project";
import { createKeyedQueue } from "./keyed-queue";
import { run } from "./system";

const require = createRequire(import.meta.url);
const provider = require("./local-build-cache.cjs") as {
  calculateFingerprintHash: (context: NativeContext) => Promise<string>;
  calculateFingerprintInputs: (context: NativeContext) => Promise<NativeInputs>;
  recordBuildCreatedFiles: (context: NativeContext, inputsBeforeBuild: NativeInputs) => Promise<string | null>;
  resolveBuildCache: (
    context: NativeContext,
    options?: { rebuild?: boolean },
  ) => Promise<string | null>;
  uploadBuildCache: (context: NativeContext & { buildPath: string }) => Promise<void>;
  releaseBuildCache: (context: NativeContext) => void;
  _testing: {
    DEFAULT_CACHE_DIRECTORY: string;
    cachedApp: (entry: string) => string | null;
    entryDirectory: (context: NativeContext, options?: { cacheDirectory?: string }) => string;
  };
};

export type NativePlatform = "ios" | "android";

type NativeInputs = { fingerprint: string; digests: Record<string, string> };

type NativeContext = {
  platform: NativePlatform;
  projectRoot: string;
  fingerprintHash: string;
  runOptions: { configuration: "Debug" | "Release"; developerDirectory: string | null };
};

export type NativeBuildPlan = {
  worktreePath: string;
  platform: NativePlatform;
  mode: BuildMode;
  configuration: "Debug" | "Release";
  bundleId: string;
  nativeAuthProvider: string | null;
  nativeAuthIdentifierDeclared: boolean;
  googleServicesFile: string | null;
  fingerprint: string;
  cacheHit: boolean;
  artifactPath: string | null;
  installed: boolean | null;
  installedArtifactMatches: boolean | null;
  decision: "reuse" | "build";
};

const buildOperations = new Map<string, Promise<string>>();
const serializeOneBuild = createKeyedQueue();

function nativeRunOptions(
  project: Project,
  platform: NativePlatform,
  configuration: "Debug" | "Release",
): NativeContext["runOptions"] {
  return {
    configuration,
    developerDirectory: platform === "ios" ? project.xcodeDeveloperDirectory() : null,
  };
}

function xcodeEnvironment(developerDirectory: string | null): Record<string, string> {
  return developerDirectory ? { DEVELOPER_DIR: developerDirectory } : {};
}

function configurationFor(mode: BuildMode): "Debug" | "Release" {
  return mode === "debug" ? "Debug" : "Release";
}

/** Simulator UDIDs are UUIDs; anything else is an adb serial. */
export function platformForDevice(deviceId: string): NativePlatform {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deviceId)
    ? "ios"
    : "android";
}

export function nativeIdentifierFor(
  project: Project,
  platform: NativePlatform,
  mode: BuildMode,
): string {
  return platform === "ios" ? project.nativeShells[mode].bundleId : project.androidPackageFor(mode);
}

async function installedOnSimulator(
  simulatorUdid: string | undefined,
  bundleId: string,
): Promise<boolean | null> {
  if (!simulatorUdid) return null;
  const result = await run("xcrun", [
    "simctl",
    "get_app_container",
    simulatorUdid,
    bundleId,
    "app",
  ]);
  return result.exitCode === 0;
}

async function simulatorAppMatches(
  simulatorUdid: string | undefined,
  bundleId: string,
  artifactPath: string | null,
): Promise<boolean | null> {
  if (!simulatorUdid || !artifactPath) return null;
  const container = await run("xcrun", [
    "simctl",
    "get_app_container",
    simulatorUdid,
    bundleId,
    "app",
  ]);
  if (container.exitCode !== 0) return false;
  const executable = await run("plutil", [
    "-extract",
    "CFBundleExecutable",
    "raw",
    "-o",
    "-",
    path.join(artifactPath, "Info.plist"),
  ]);
  const executableName = executable.stdout.trim();
  if (executable.exitCode !== 0 || !executableName) return false;
  const cachedExecutable = path.join(artifactPath, executableName);
  const installedExecutable = path.join(container.stdout.trim(), executableName);
  if (!fs.existsSync(cachedExecutable) || !fs.existsSync(installedExecutable)) return false;
  return (await run("cmp", ["-s", cachedExecutable, installedExecutable])).exitCode === 0;
}

async function installedOn(
  platform: NativePlatform,
  deviceId: string | undefined,
  identifier: string,
): Promise<boolean | null> {
  if (!deviceId) return null;
  return platform === "ios"
    ? installedOnSimulator(deviceId, identifier)
    : androidPackageInstalled(deviceId, identifier);
}

async function installedArtifactMatches(
  platform: NativePlatform,
  deviceId: string | undefined,
  identifier: string,
  artifactPath: string | null,
): Promise<boolean | null> {
  if (!deviceId || !artifactPath) return null;
  return platform === "ios"
    ? simulatorAppMatches(deviceId, identifier, artifactPath)
    : installedApkMatches(deviceId, identifier, artifactPath);
}

export async function nativeBuildPlan(
  project: Project,
  worktreePath: string,
  mode: BuildMode,
  deviceId?: string,
): Promise<NativeBuildPlan> {
  const platform = deviceId ? platformForDevice(deviceId) : "ios";
  const one = project.framework === "one";
  if (one && platform !== "ios") {
    throw new Error("One native builds support iOS simulators only");
  }
  const configuration = configurationFor(mode);
  const context: NativeContext = {
    platform,
    projectRoot: worktreePath,
    fingerprintHash: "pending",
    runOptions: nativeRunOptions(project, platform, configuration),
  };
  const fingerprint = one ? "uncached" : await provider.calculateFingerprintHash(context);
  context.fingerprintHash = fingerprint;
  const artifactPath = one
    ? null
    : provider._testing.cachedApp(provider._testing.entryDirectory(context));
  const bundleId = nativeIdentifierFor(project, platform, mode);
  const installed = await installedOn(platform, deviceId, bundleId);
  return {
    worktreePath,
    platform,
    mode,
    configuration,
    bundleId,
    nativeAuthProvider: project.config.nativeAuth?.provider ?? null,
    nativeAuthIdentifierDeclared:
      project.config.nativeAuth?.allowedAppIdentifiers.includes(bundleId) ?? true,
    googleServicesFile: project.nativeShells[mode].googleServicesFile ?? null,
    fingerprint,
    cacheHit: artifactPath !== null,
    artifactPath,
    installed,
    installedArtifactMatches:
      installed && artifactPath
        ? await installedArtifactMatches(platform, deviceId, bundleId, artifactPath)
        : installed === false
          ? false
          : null,
    decision: artifactPath ? "reuse" : "build",
  };
}

async function installSimulatorApp(simulatorUdid: string, artifactPath: string): Promise<void> {
  const result = await run("xcrun", ["simctl", "install", simulatorUdid, artifactPath], {
    timeoutMs: 300_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || "Could not install simulator app");
  }
}

async function runLoggedStep(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  log: number,
): Promise<number> {
  fs.writeSync(log, `\n${new Date().toISOString()} ${executable} ${args.join(" ")}\n`);
  const child = spawn(executable, args, {
    cwd,
    env,
    stdio: ["ignore", log, log],
  });
  return await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

type XcodeTarget = { workspace: string; scheme: string };

function appProjectName(iosDirectory: string): string {
  const projectName = fs
    .readdirSync(iosDirectory)
    .find((entry) => entry.endsWith(".xcodeproj") && !entry.startsWith("Pods"))
    ?.replace(/\.xcodeproj$/, "");
  if (!projectName) throw new Error(`Could not find the iOS app project in ${iosDirectory}`);
  return projectName;
}

function sharedSchemes(iosDirectory: string, projectName: string): string[] {
  const schemeDirectory = path.join(
    iosDirectory,
    `${projectName}.xcodeproj`,
    "xcshareddata",
    "xcschemes",
  );
  if (!fs.existsSync(schemeDirectory)) return [];
  return fs
    .readdirSync(schemeDirectory)
    .filter((entry) => entry.endsWith(".xcscheme"))
    .map((entry) => entry.replace(/\.xcscheme$/, ""));
}

async function prepareExpoProject(
  worktreePath: string,
  environment: NodeJS.ProcessEnv,
  log: number,
  logPath: string,
): Promise<XcodeTarget> {
  const expo = path.join(worktreePath, "node_modules", ".bin", "expo");
  if (!fs.existsSync(expo)) throw new Error(`Expo CLI is missing in ${worktreePath}/node_modules`);
  // A native cache miss must regenerate the managed iOS project and run the
  // config-plugin/post-install pipeline. Cache hits skip all three steps.
  const prebuildExitCode = await runLoggedStep(
    expo,
    ["prebuild", "--platform", "ios", "--no-install"],
    worktreePath,
    environment,
    log,
  );
  if (prebuildExitCode !== 0) {
    throw new Error(`iOS prebuild failed with exit ${prebuildExitCode}; see ${logPath}`);
  }
  const iosDirectory = path.join(worktreePath, "ios");
  const podsExitCode = await runLoggedStep("pod", ["install"], iosDirectory, environment, log);
  if (podsExitCode !== 0) {
    throw new Error(`CocoaPods install failed with exit ${podsExitCode}; see ${logPath}`);
  }
  const projectName = appProjectName(iosDirectory);
  const workspace = path.join(iosDirectory, `${projectName}.xcworkspace`);
  const [scheme] = sharedSchemes(iosDirectory, projectName);
  if (!scheme || !fs.existsSync(workspace)) {
    throw new Error(`Could not resolve the generated iOS workspace and scheme in ${iosDirectory}`);
  }
  return { workspace, scheme };
}

function podsInSync(iosDirectory: string): boolean {
  const lockfile = path.join(iosDirectory, "Podfile.lock");
  const manifest = path.join(iosDirectory, "Pods", "Manifest.lock");
  return (
    fs.existsSync(lockfile) &&
    fs.existsSync(manifest) &&
    fs.readFileSync(lockfile).equals(fs.readFileSync(manifest))
  );
}

async function ensureGemsInstalled(
  worktreePath: string,
  environment: NodeJS.ProcessEnv,
  log: number,
  logPath: string,
): Promise<void> {
  if ((await runLoggedStep("bundle", ["check"], worktreePath, environment, log)) === 0) return;
  const installExitCode = await runLoggedStep("bundle", ["install"], worktreePath, environment, log);
  if (installExitCode !== 0) {
    throw new Error(`bundle install failed with exit ${installExitCode}; see ${logPath}`);
  }
}

/** Bare React Native projects own their ios/ directory, so it is built as checked in. */
async function prepareBareProject(
  worktreePath: string,
  mode: BuildMode,
  xcodeScheme: string | undefined,
  environment: NodeJS.ProcessEnv,
  log: number,
  logPath: string,
): Promise<XcodeTarget> {
  const iosDirectory = path.join(worktreePath, "ios");
  if (!podsInSync(iosDirectory)) {
    const usesBundler = fs.existsSync(path.join(worktreePath, "Gemfile"));
    if (usesBundler) await ensureGemsInstalled(worktreePath, environment, log, logPath);
    const [executable, args] = usesBundler
      ? ["bundle", ["exec", "pod", "install", "--project-directory=ios"]]
      : ["pod", ["install", "--project-directory=ios"]];
    const podsExitCode = await runLoggedStep(executable, args, worktreePath, environment, log);
    if (podsExitCode !== 0) {
      throw new Error(`CocoaPods install failed with exit ${podsExitCode}; see ${logPath}`);
    }
  }
  const projectName = appProjectName(iosDirectory);
  const workspace = path.join(iosDirectory, `${projectName}.xcworkspace`);
  const scheme = xcodeScheme ?? projectName;
  if (!fs.existsSync(workspace)) throw new Error(`iOS workspace is missing: ${workspace}`);
  if (!sharedSchemes(iosDirectory, projectName).includes(scheme)) {
    throw new Error(
      `Shared scheme "${scheme}" not found in ${projectName}.xcodeproj; set nativeShells.${mode}.xcodeScheme`,
    );
  }
  return { workspace, scheme };
}

async function buildIosArtifact(
  project: Project,
  worktreePath: string,
  simulatorUdid: string,
  mode: BuildMode,
  environment: NodeJS.ProcessEnv,
  log: number,
  logPath: string,
): Promise<string> {
  const configuration = configurationFor(mode);
  const { workspace, scheme } =
    project.framework === "react-native"
      ? await prepareBareProject(
          worktreePath,
          mode,
          project.nativeShells[mode].xcodeScheme,
          environment,
          log,
          logPath,
        )
      : await prepareExpoProject(worktreePath, environment, log, logPath);
  const xcodeArgs = [
    "-workspace",
    workspace,
    "-scheme",
    scheme,
    "-configuration",
    configuration,
    "-destination",
    `id=${simulatorUdid}`,
    "ONLY_ACTIVE_ARCH=YES",
    `ARCHS=${process.arch === "arm64" ? "arm64" : "x86_64"}`,
  ];
  const buildExitCode = await runLoggedStep(
    "xcodebuild",
    [...xcodeArgs, "build"],
    worktreePath,
    environment,
    log,
  );
  if (buildExitCode !== 0) {
    throw new Error(
      `${configuration} native build failed with exit ${buildExitCode}; see ${logPath}`,
    );
  }
  const settingsResult = await run("xcodebuild", [...xcodeArgs, "-showBuildSettings", "-json"], {
    cwd: worktreePath,
    env: environment,
    timeoutMs: 30_000,
  });
  if (settingsResult.exitCode !== 0) {
    throw new Error(`Could not resolve the built app path; see ${logPath}`);
  }
  const settings = JSON.parse(settingsResult.stdout) as Array<{
    buildSettings?: Record<string, string>;
  }>;
  const appTargets = settings.filter(({ buildSettings }) =>
    (buildSettings?.FULL_PRODUCT_NAME || "").endsWith(".app"),
  );
  const appSettings = (
    appTargets.find(
      ({ buildSettings }) =>
        buildSettings?.PRODUCT_BUNDLE_IDENTIFIER === project.nativeShells[mode].bundleId,
    ) ?? appTargets[0]
  )?.buildSettings;
  const buildPath = appSettings
    ? path.join(appSettings.TARGET_BUILD_DIR, appSettings.FULL_PRODUCT_NAME)
    : null;
  if (!buildPath || !fs.existsSync(buildPath)) {
    throw new Error(`xcodebuild succeeded but its .app product was not found; see ${logPath}`);
  }
  return buildPath;
}

function androidArchitecture(): string {
  return process.arch === "arm64" ? "arm64-v8a" : "x86_64";
}

function builtApk(outputDirectory: string, logPath: string): string {
  const apks = fs.existsSync(outputDirectory)
    ? fs.readdirSync(outputDirectory).filter((entry) => entry.endsWith(".apk"))
    : [];
  const apk =
    apks.length === 1
      ? apks[0]
      : apks.find((entry) => entry.includes(androidArchitecture())) ??
        apks.find((entry) => entry.includes("universal"));
  if (!apk) throw new Error(`Gradle succeeded but no single .apk was found in ${outputDirectory}; see ${logPath}`);
  return path.join(outputDirectory, apk);
}

/** Bare React Native projects own their android/ directory, so it is built as checked in. */
async function buildAndroidArtifact(
  project: Project,
  worktreePath: string,
  mode: BuildMode,
  environment: NodeJS.ProcessEnv,
  log: number,
  logPath: string,
): Promise<string> {
  if (project.framework !== "react-native") {
    throw new Error('Android native builds need framework "react-native" in .sim-fleet/project.json');
  }
  const androidDirectory = path.join(worktreePath, "android");
  const variant = mode === "debug" ? "Debug" : "Release";
  const buildExitCode = await runLoggedStep(
    path.join(androidDirectory, "gradlew"),
    [`:app:assemble${variant}`, `-PreactNativeArchitectures=${androidArchitecture()}`],
    androidDirectory,
    environment,
    log,
  );
  if (buildExitCode !== 0) {
    throw new Error(`Android ${variant} build failed with exit ${buildExitCode}; see ${logPath}`);
  }
  return builtApk(path.join(androidDirectory, "app", "build", "outputs", "apk", mode), logPath);
}

async function buildNativeShell(
  project: Project,
  worktreePath: string,
  deviceId: string,
  mode: BuildMode,
  fingerprint: string,
  rebuild: boolean,
): Promise<string> {
  const platform = platformForDevice(deviceId);
  const configuration = configurationFor(mode);
  const context: NativeContext = {
    platform,
    projectRoot: worktreePath,
    fingerprintHash: fingerprint,
    runOptions: nativeRunOptions(project, platform, configuration),
  };
  const cacheResult = await provider.resolveBuildCache(context, { rebuild });
  if (cacheResult) return cacheResult;
  const inputsBeforeBuild = await provider.calculateFingerprintInputs(context);
  const environment = {
    ...process.env,
    ...xcodeEnvironment(context.runOptions.developerDirectory),
    NODE_ENV: mode === "debug" ? "development" : "production",
    ...project.bundleEnv({ environment: "development", mode, port: "embedded" }),
    EXPO_NO_DOTENV: "1",
    EXPO_NO_INTERACTIVE: "1",
  };
  const logsDirectory = path.join(FLEET_CONFIG.stateDirectory, "logs", "native");
  fs.mkdirSync(logsDirectory, { recursive: true });
  const logPath = path.join(logsDirectory, `${mode}-${Date.now().toString(36)}.log`);
  const log = fs.openSync(logPath, "a");
  try {
    const buildPath =
      platform === "ios"
        ? await buildIosArtifact(project, worktreePath, deviceId, mode, environment, log, logPath)
        : await buildAndroidArtifact(project, worktreePath, mode, environment, log, logPath);
    await provider.uploadBuildCache({ ...context, buildPath });
  } catch (error) {
    provider.releaseBuildCache(context);
    throw error;
  } finally {
    fs.closeSync(log);
  }
  await provider.recordBuildCreatedFiles(context, inputsBeforeBuild).catch(() => null);
  const artifactPath = provider._testing.cachedApp(provider._testing.entryDirectory(context));
  if (!artifactPath) {
    throw new Error(
      "Native build completed but the build cache provider did not publish an artifact",
    );
  }
  return artifactPath;
}

function latestAppChange(artifactPath: string): bigint | null {
  if (!fs.existsSync(artifactPath)) return null;
  let latest = 0n;
  const pendingPaths = [artifactPath];
  while (pendingPaths.length > 0) {
    const entryPath = pendingPaths.pop()!;
    const entry = fs.lstatSync(entryPath, { bigint: true });
    const { ctimeNs } = entry;
    if (ctimeNs > latest) latest = ctimeNs;
    if (entry.isDirectory()) {
      for (const child of fs.readdirSync(entryPath)) {
        pendingPaths.push(path.join(entryPath, child));
      }
    }
  }
  return latest;
}

async function buildAndInstallOneApp(
  project: Project,
  plan: NativeBuildPlan,
  deviceId: string,
  environment: AppEnvironment,
  beforeInstall: () => void,
): Promise<string> {
  const { worktreePath, mode, bundleId } = plan;
  const artifactPath = path.join(
    worktreePath,
    ".one",
    "native",
    "ios-simulator",
    `${project.nativeShells[mode].appName}.app`,
  );
  const plistPath = path.join(artifactPath, "Info.plist");
  const previousChange = latestAppChange(artifactPath);
  const logsDirectory = path.join(FLEET_CONFIG.stateDirectory, "logs", "native");
  fs.mkdirSync(logsDirectory, { recursive: true });
  const logPath = path.join(logsDirectory, `one-${mode}-${randomUUID()}.log`);
  const log = fs.openSync(logPath, "a");
  try {
    const buildEnvironment = {
      ...process.env,
      ...xcodeEnvironment(project.xcodeDeveloperDirectory()),
      ...project.bundleEnv({ environment, mode, port: "embedded" }),
    };
    const exitCode = await runLoggedStep("bun", ["run", "build:ios"], worktreePath, buildEnvironment, log);
    if (exitCode !== 0) throw new Error(`One iOS build failed. See ${logPath}`);
  } finally {
    fs.closeSync(log);
  }

  if (previousChange !== null && latestAppChange(artifactPath) === previousChange) {
    throw new Error(`One iOS build did not update ${artifactPath}. See ${logPath}`);
  }
  const identifier = await run("plutil", [
    "-extract", "CFBundleIdentifier", "raw", "-expect", "string", "-o", "-", plistPath,
  ]);
  if (identifier.exitCode !== 0) {
    throw new Error(`Could not read One iOS bundle identifier from ${plistPath}`);
  }
  const builtBundleId = identifier.stdout.trim();
  if (builtBundleId !== bundleId) {
    throw new Error(`One iOS build produced ${builtBundleId}; expected ${bundleId}`);
  }
  beforeInstall();
  await installSimulatorApp(deviceId, artifactPath);
  return artifactPath;
}

export type NativeCacheOutcome = "hit" | "built" | "waited" | "forced";

export async function ensureOneApp(
  project: Project,
  worktreePath: string,
  deviceId: string,
  mode: BuildMode,
  { environment = "development", beforeInstall = () => undefined }: {
    environment?: AppEnvironment;
    beforeInstall?: () => void;
  } = {},
): Promise<NativeBuildPlan & { cacheOutcome: NativeCacheOutcome }> {
  const plan = await nativeBuildPlan(project, worktreePath, mode, deviceId);
  const artifactPath = await serializeOneBuild(`one:${fs.realpathSync(worktreePath)}`, () =>
    buildAndInstallOneApp(project, plan, deviceId, environment, beforeInstall),
  );
  return { ...plan, artifactPath, installed: true, installedArtifactMatches: true, cacheOutcome: "built" };
}

export async function ensureNativeShell(
  project: Project,
  worktreePath: string,
  deviceId: string,
  mode: BuildMode,
  { force = false }: { force?: boolean } = {},
): Promise<NativeBuildPlan & { cacheOutcome: NativeCacheOutcome }> {
  if (project.framework === "one") throw new Error("One apps build and install through ensureOneApp");
  const initial = await nativeBuildPlan(project, worktreePath, mode, deviceId);
  let artifactPath = force ? null : initial.artifactPath;
  let cacheOutcome: NativeCacheOutcome = artifactPath ? "hit" : force ? "forced" : "built";
  if (!artifactPath) {
    const key = `${project.root}\0${initial.platform}\0${mode}\0${initial.fingerprint}`;
    const active = buildOperations.get(key);
    if (active) {
      cacheOutcome = "waited";
      artifactPath = await active;
    } else {
      const operation = buildNativeShell(
        project,
        worktreePath,
        deviceId,
        mode,
        initial.fingerprint,
        force,
      );
      buildOperations.set(key, operation);
      try {
        artifactPath = await operation;
      } finally {
        buildOperations.delete(key);
      }
    }
  }
  if (!(await installedArtifactMatches(initial.platform, deviceId, initial.bundleId, artifactPath))) {
    if (initial.platform === "ios") await installSimulatorApp(deviceId, artifactPath);
    else await installApk(deviceId, initial.bundleId, artifactPath);
  }
  return {
    ...(await nativeBuildPlan(project, worktreePath, mode, deviceId)),
    cacheOutcome,
  };
}

function releaseEntryFile(project: Project, worktreePath: string): string {
  const declared = project.config.release?.entryFile;
  if (declared) return path.join(worktreePath, declared);
  const candidate = ["index.ts", "index.tsx", "index.js"]
    .map((name) => path.join(worktreePath, name))
    .find((file) => fs.existsSync(file));
  if (!candidate) throw new Error(`No release entry file found in ${worktreePath}`);
  return candidate;
}

export async function createRebundledRelease(
  project: Project,
  worktreePath: string,
  simulatorUdid: string,
  environment: AppEnvironment,
): Promise<{ artifactPath: string; fingerprint: string }> {
  const ensured = await ensureNativeShell(project, worktreePath, simulatorUdid, "release");
  if (!ensured.artifactPath) throw new Error("Release native shell is unavailable");
  const destinationRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sim-fleet-release-"));
  const destination = path.join(destinationRoot, path.basename(ensured.artifactPath));
  fs.cpSync(ensured.artifactPath, destination, { recursive: true });
  const expo = path.join(worktreePath, "node_modules", ".bin", "expo");
  const releaseEnvironment = {
    ...process.env,
    ...xcodeEnvironment(project.xcodeDeveloperDirectory()),
    NODE_ENV: "production",
    METRO_PORT: "embedded",
    ...project.bundleEnv({ environment, mode: "release", port: "embedded" }),
    EXPO_NO_DOTENV: "1",
    EXPO_NO_INTERACTIVE: "1",
  };
  try {
    // Expo's run:ios --binary rebundle path only accepts development-client
    // binaries. Build the Hermes payload directly into a disposable copy of
    // the cached production shell, then install and launch it with simctl.
    const configResult = await run(expo, ["config", "--type", "public", "--json"], {
      cwd: worktreePath,
      env: releaseEnvironment,
    });
    if (configResult.exitCode !== 0) {
      throw new Error(configResult.stderr.trim() || "Could not generate release app config");
    }
    const publicConfig = JSON.parse(configResult.stdout) as unknown;
    fs.writeFileSync(
      path.join(destination, "EXConstants.bundle", "app.config"),
      `${JSON.stringify(publicConfig)}\n`,
    );
    const updatesPlist = path.join(destination, "Expo.plist");
    if (fs.existsSync(updatesPlist)) {
      const disableUpdates = await run("plutil", [
        "-replace",
        "EXUpdatesEnabled",
        "-bool",
        "NO",
        updatesPlist,
      ]);
      if (disableUpdates.exitCode !== 0) {
        throw new Error(
          disableUpdates.stderr.trim() || "Could not disable OTA in local release shell",
        );
      }
    }

    const bundlePath = path.join(destination, "main.jsbundle");
    const bundleResult = await run(
      expo,
      [
        "export:embed",
        "--entry-file",
        releaseEntryFile(project, worktreePath),
        "--platform",
        "ios",
        "--dev",
        "false",
        "--minify",
        "false",
        "--bundle-output",
        bundlePath,
        "--assets-dest",
        destination,
        "--max-workers",
        String(FLEET_CONFIG.metroMaxWorkers),
        "--bytecode",
      ],
      { cwd: worktreePath, env: releaseEnvironment, timeoutMs: 900_000 },
    );
    if (bundleResult.exitCode !== 0 || !fs.existsSync(bundlePath)) {
      throw new Error(
        bundleResult.stderr.trim() || bundleResult.stdout.trim() || "Release rebundle failed",
      );
    }

    const signResult = await run("codesign", ["--force", "--deep", "--sign", "-", destination]);
    if (signResult.exitCode !== 0) {
      throw new Error(signResult.stderr.trim() || "Could not sign rebundled simulator app");
    }
    await installSimulatorApp(simulatorUdid, destination);
    await launchEmbeddedApp(simulatorUdid, project.nativeShells.release.bundleId);
    return { artifactPath: ensured.artifactPath, fingerprint: ensured.fingerprint };
  } finally {
    fs.rmSync(destinationRoot, { recursive: true, force: true });
  }
}

export async function launchEmbeddedApp(simulatorUdid: string, bundleId: string): Promise<void> {
  const launch = await run("xcrun", [
    "simctl",
    "launch",
    "--terminate-running-process",
    simulatorUdid,
    bundleId,
  ]);
  if (launch.exitCode !== 0) {
    throw new Error(launch.stderr.trim() || launch.stdout.trim() || "Simulator launch failed");
  }
}

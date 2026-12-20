import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import type { LaneKind } from "./lanes";
import type { DevicePlatform } from "./state";

const { mainCheckoutFor } = require("./git-checkout.cjs") as {
  mainCheckoutFor: (directory: string) => string | null;
};

export const APP_ENVIRONMENTS = ["development", "staging", "preprod", "production"] as const;
export const BUILD_MODES = ["debug", "release"] as const;

export type AppEnvironment = (typeof APP_ENVIRONMENTS)[number];
export type BuildMode = (typeof BUILD_MODES)[number];
export type Framework = "expo" | "react-native" | "one";

type Variant = {
  appName: string;
  bundleId: string;
  scheme: string;
  googleServicesFile?: string;
  portRange: readonly [number, number];
};

type NativeShell = Omit<Variant, "portRange"> & {
  legacySchemes?: string[];
  /** Android application ID when it differs from the iOS bundle identifier. */
  androidPackage?: string;
  /** Shared Xcode scheme for bare React Native builds; defaults to the app project name. */
  xcodeScheme?: string;
};

/**
 * Values may reference `{environment}`, `{mode}`, and `{port}`. Release bundling
 * renders the same templates with `{port}` set to `embedded`.
 */
type EnvTemplate = Record<string, string>;

export type ProjectConfigFile = {
  schemaVersion: 1;
  projectName: string;
  /** "react-native" runs Metro through the React Native CLI and launches without a dev client (default "expo"). */
  framework?: Framework;
  nativeAuth?: {
    provider: string;
    allowedAppIdentifiers: string[];
  };
  nativeShells: Record<BuildMode, NativeShell>;
  environments: Record<AppEnvironment, { envFile?: string; portRange: [number, number] }>;
  /** Host directory names; defaults derive from projectName. */
  stateDirectoryName?: string;
  cacheDirectoryName?: string;
  simslimProfile?: string;
  /** Slim every booted device automatically unless opted out (default true). */
  autoSlim?: boolean;
  /** Process names the dashboard treats as "the app" when attributing memory. */
  appProcessNames?: string[];
  metro?: {
    env?: EnvTemplate;
    modeEnv?: Partial<Record<BuildMode, EnvTemplate>>;
  };
  release?: {
    entryFile?: string;
  };
  nativeFingerprint?: {
    rootFiles?: string[];
    sourceDirectories?: string[];
    localNativeDirectories?: string[];
    localNativeFiles?: string[];
  };
  worktrees?: {
    baseRef?: string;
    overlayFiles?: string[];
    removedFiles?: string[];
    sharedPaths?: string[];
    /** Skill directories (relative to the main checkout) linked into new worktrees. */
    skills?: string[];
    /** Home-directory entries surfaced as extra checkouts when their name has one of these prefixes. */
    legacyHomePrefixes?: string[];
  };
  lanes?: {
    iosSimulators?: string[];
    iosStockSimulators?: string[];
    iosTabletSimulators?: string[];
    androidAvds?: string[];
    androidStockAvds?: string[];
    androidTabletAvds?: string[];
  };
  ios?: {
    /**
     * Xcode that builds this project, as the Xcode.app path or its Contents/Developer
     * directory; defaults to the one xcode-select picks.
     */
    xcodePath?: string;
  };
  android?: {
    /** Launcher activity; defaults to the package's resolved launcher. */
    activity?: string;
    /** Extra avdslim flags applied to boot/slim (e.g. ["--keep=com.google.android.apps.maps"]). */
    avdslimArgs?: string[];
  };
};

export const PROJECT_CONFIG_RELATIVE_PATH = path.join(".sim-fleet", "project.json");

function hasProjectConfig(directory: string): boolean {
  return fs.existsSync(path.join(directory, PROJECT_CONFIG_RELATIVE_PATH));
}

/**
 * The fleet always runs against the main checkout: that is where shared
 * dependencies, skills, and the worktree overlay live. Running the CLI from a
 * linked feature worktree therefore resolves to its main checkout.
 */
export function resolveProjectRoot(start: string): string {
  let directory = path.resolve(start);
  for (;;) {
    if (hasProjectConfig(directory)) break;
    const parent = path.dirname(directory);
    if (parent === directory) {
      const main = mainCheckoutFor(start);
      if (main && hasProjectConfig(main)) return main;
      throw new Error(
        `No ${PROJECT_CONFIG_RELATIVE_PATH} found in ${start} or its parents. ` +
          "Run simfleet from a project that declares one, or set SIM_FLEET_PROJECT_ROOT.",
      );
    }
    directory = parent;
  }
  const main = mainCheckoutFor(directory);
  return main && hasProjectConfig(main) ? main : directory;
}

export type LanesConfig = NonNullable<ProjectConfigFile["lanes"]>;

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

export const LANE_POOL_KEYS: Record<DevicePlatform, Record<LaneKind, keyof LanesConfig>> = {
  ios: { slim: "iosSimulators", stock: "iosStockSimulators", tablet: "iosTabletSimulators" },
  android: { slim: "androidAvds", stock: "androidStockAvds", tablet: "androidTabletAvds" },
};

const LANE_POOL_NAMES = Object.values(LANE_POOL_KEYS).flatMap((pools) => Object.values(pools));

function parseLanes(lanes: unknown, projectConfigPath: string): LanesConfig | undefined {
  if (lanes === undefined || lanes === null) return undefined;
  if (typeof lanes !== "object" || Array.isArray(lanes)) {
    throw new Error(`lanes in ${projectConfigPath} must be an object of device name lists`);
  }
  const declaredPools = lanes as Record<string, unknown>;
  const pools: LanesConfig = {};
  for (const pool of LANE_POOL_NAMES) {
    const deviceNames = declaredPools[pool];
    if (deviceNames === undefined) continue;
    if (!isStringList(deviceNames)) {
      throw new Error(`lanes.${pool} in ${projectConfigPath} must be a list of device names`);
    }
    pools[pool] = deviceNames;
  }
  return pools;
}

function unknownPoolKeys(declaredLanes: unknown): string[] {
  if (typeof declaredLanes !== "object" || declaredLanes === null) return [];
  const poolNames: string[] = LANE_POOL_NAMES;
  return Object.keys(declaredLanes).filter((key) => !poolNames.includes(key) && !key.startsWith("_"));
}

type UncheckedProjectConfigFile = Omit<ProjectConfigFile, "lanes"> & { lanes?: unknown };

function readUncheckedProjectConfigFile(projectConfigPath: string): UncheckedProjectConfigFile {
  const config = JSON.parse(fs.readFileSync(projectConfigPath, "utf8")) as UncheckedProjectConfigFile | null;
  if (config?.schemaVersion !== 1) {
    throw new Error(`Unsupported simulator fleet project schema in ${projectConfigPath}`);
  }
  return config;
}

function readProjectConfigFile(projectConfigPath: string): ProjectConfigFile {
  const config = readUncheckedProjectConfigFile(projectConfigPath);
  return { ...config, lanes: parseLanes(config.lanes, projectConfigPath) };
}

export function loadProjectConfig(projectRoot: string): ProjectConfigFile {
  const projectConfigPath = path.join(projectRoot, PROJECT_CONFIG_RELATIVE_PATH);
  const config = readProjectConfigFile(projectConfigPath);
  for (const [mode, shell] of Object.entries(config.nativeShells)) {
    if (config.nativeAuth && !config.nativeAuth.allowedAppIdentifiers.includes(shell.bundleId)) {
      throw new Error(
        `${mode} native shell ${shell.bundleId} is not declared in nativeAuth.allowedAppIdentifiers`,
      );
    }
    if (shell.bundleId.includes(".wt")) {
      throw new Error(`${mode} native shell must not use a worktree-derived bundle identifier`);
    }
    if (!shell.googleServicesFile) continue;
    const googleServicesPath = path.resolve(projectRoot, shell.googleServicesFile);
    if (!fs.existsSync(googleServicesPath)) {
      throw new Error(
        `${mode} native shell GoogleService-Info file is missing: ${googleServicesPath}`,
      );
    }
    if (
      !fs.readFileSync(googleServicesPath, "utf8").includes(`<string>${shell.bundleId}</string>`)
    ) {
      throw new Error(
        `${mode} native shell ${shell.bundleId} does not match ${shell.googleServicesFile}`,
      );
    }
  }
  return config;
}

export function projectLanesReader(
  projectRoot: string,
  initialLanes: LanesConfig | undefined,
): () => LanesConfig | undefined {
  const projectConfigPath = path.join(projectRoot, PROJECT_CONFIG_RELATIVE_PATH);
  let lastValidLanes = initialLanes;
  let lastWarnedProblem: string | null = null;
  const keepPreviousPools = (problem: string) => {
    if (problem !== lastWarnedProblem) console.warn(`[sim-fleet] keeping the previous lane pools; ${problem}`);
    lastWarnedProblem = problem;
  };
  let lastWarnedUnknownKeys = "";
  const warnUnknownPoolKeys = (unknownKeys: string[]) => {
    const listedKeys = unknownKeys.join(", ");
    if (listedKeys && listedKeys !== lastWarnedUnknownKeys) {
      console.warn(
        `[sim-fleet] ignoring lanes keys that name no pool in ${projectConfigPath}: ${listedKeys}. Pools are ${LANE_POOL_NAMES.join(", ")}; start a key with _ to mark it a comment`,
      );
    }
    lastWarnedUnknownKeys = listedKeys;
  };
  return () => {
    let lanes: LanesConfig | undefined;
    try {
      const config = readUncheckedProjectConfigFile(projectConfigPath);
      lanes = parseLanes(config.lanes, projectConfigPath);
      warnUnknownPoolKeys(unknownPoolKeys(config.lanes));
    } catch (error) {
      keepPreviousPools(`reading ${projectConfigPath} failed: ${error}`);
      return lastValidLanes;
    }
    if (!lanes && lastValidLanes) {
      keepPreviousPools(
        `${projectConfigPath} declares no lanes. "lanes": {} drops every fixed pool; slim lanes then use any device outside a pool`,
      );
      return lastValidLanes;
    }
    lastValidLanes = lanes;
    lastWarnedProblem = null;
    return lanes;
  };
}

export const PROJECT_ROOT = resolveProjectRoot(process.env.SIM_FLEET_PROJECT_ROOT || process.cwd());
const projectConfig = loadProjectConfig(PROJECT_ROOT);
const { lanes: startupLanes, ...projectConfigWithoutLanes } = projectConfig;
export const PROJECT_CONFIG = projectConfigWithoutLanes;
export const projectLanes = projectLanesReader(PROJECT_ROOT, startupLanes);
export const FRAMEWORK: Framework = projectConfig.framework || "expo";

/**
 * Native shells are shared by every runtime environment. Environment-specific
 * API keys and endpoints belong to the JS bundle served by a lane, so changing
 * staging/preprod/production must never force a native build.
 */
export const NATIVE_SHELLS: Record<BuildMode, NativeShell> = {
  debug: projectConfig.nativeShells.debug,
  release: projectConfig.nativeShells.release,
};

export function androidPackageFor(mode: BuildMode): string {
  return NATIVE_SHELLS[mode].androidPackage || NATIVE_SHELLS[mode].bundleId;
}

/**
 * Bundle identifiers are stable native identities, never worktree identities.
 * Worktree isolation comes from assigning one device and Metro port per lane.
 */
export const VARIANTS = Object.fromEntries(
  APP_ENVIRONMENTS.map((environment) => [
    environment,
    Object.fromEntries(
      BUILD_MODES.map((mode) => [
        mode,
        { ...NATIVE_SHELLS[mode], portRange: projectConfig.environments[environment].portRange },
      ]),
    ),
  ]),
) as unknown as Record<AppEnvironment, Record<BuildMode, Variant>>;

function defaultDirectoryName(): string {
  return `${projectConfig.projectName} Sim Fleet`;
}

export const FLEET_CONFIG = {
  host: "127.0.0.1",
  dashboardPort: Number(process.env.SIM_FLEET_UI_PORT || 8790),
  browserControlPort: Number(process.env.SIM_FLEET_CONTROL_PORT || 8421),
  metroMaxWorkers: Number(process.env.SIM_FLEET_METRO_WORKERS || 1),
  minFreeDiskGb: Number(process.env.SIM_FLEET_MIN_FREE_GB ?? 15),
  stateDirectory: process.env.SIM_FLEET_STATE_DIR
    ? path.resolve(process.env.SIM_FLEET_STATE_DIR)
    : path.join(
        os.homedir(),
        "Library",
        "Application Support",
        projectConfig.stateDirectoryName || defaultDirectoryName(),
      ),
  /**
   * A server with its own state folder (a test instance beside the shared one) sees none of the
   * shared server's lanes or claims, so it leaves alone every device it did not boot itself.
   */
  managesUnbootedDevices: !process.env.SIM_FLEET_STATE_DIR,
  simslimProfilePath: projectConfig.simslimProfile
    ? path.resolve(PROJECT_ROOT, projectConfig.simslimProfile)
    : null,
  screenshotRefreshMs: 4000,
} as const;

export function xcodeDeveloperDirectory(xcodePath: string, projectRoot: string): string {
  const resolved = path.resolve(projectRoot, xcodePath.replace(/^~(?=$|\/)/, os.homedir()));
  return resolved.endsWith(".app") ? path.join(resolved, "Contents", "Developer") : resolved;
}

export function projectXcodeDeveloperDirectory(): string | null {
  const xcodePath = projectConfig.ios?.xcodePath;
  if (!xcodePath) return null;
  const developerDirectory = xcodeDeveloperDirectory(xcodePath, PROJECT_ROOT);
  if (!fs.existsSync(path.join(developerDirectory, "usr", "bin", "xcodebuild"))) {
    throw new Error(
      `ios.xcodePath in ${PROJECT_CONFIG_RELATIVE_PATH} names ${xcodePath}, which has no xcodebuild at ${developerDirectory}`,
    );
  }
  return developerDirectory;
}

export function renderEnvTemplate(
  template: EnvTemplate | undefined,
  values: { environment: AppEnvironment; mode: BuildMode; port: number | "embedded" },
): Record<string, string> {
  const rendered: Record<string, string> = {};
  for (const [key, value] of Object.entries(template || {})) {
    rendered[key] = value
      .replaceAll("{environment}", values.environment)
      .replaceAll("{mode}", values.mode)
      .replaceAll("{port}", String(values.port));
  }
  return rendered;
}

/** Project-declared environment for a Metro server or embedded bundle. */
export function projectBundleEnv(values: {
  environment: AppEnvironment;
  mode: BuildMode;
  port: number | "embedded";
}): Record<string, string> {
  return {
    ...renderEnvTemplate(projectConfig.metro?.env, values),
    ...renderEnvTemplate(projectConfig.metro?.modeEnv?.[values.mode], values),
  };
}

export function getVariant(environment: AppEnvironment, mode: BuildMode): Variant {
  return VARIANTS[environment][mode];
}

export function isAppEnvironment(value: unknown): value is AppEnvironment {
  return typeof value === "string" && APP_ENVIRONMENTS.includes(value as AppEnvironment);
}

export function isBuildMode(value: unknown): value is BuildMode {
  return typeof value === "string" && BUILD_MODES.includes(value as BuildMode);
}

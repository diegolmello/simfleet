import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const APP_ENVIRONMENTS = ["development", "staging", "preprod", "production"] as const;
export const BUILD_MODES = ["debug", "release"] as const;

export type AppEnvironment = (typeof APP_ENVIRONMENTS)[number];
export type BuildMode = (typeof BUILD_MODES)[number];
export type Framework = "expo" | "react-native";

export type Variant = {
  appName: string;
  bundleId: string;
  scheme: string;
  googleServicesFile?: string;
  portRange: readonly [number, number];
};

export type NativeShell = Omit<Variant, "portRange"> & {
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
export type EnvTemplate = Record<string, string>;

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

function mainCheckoutFor(directory: string): string | null {
  const result = spawnSync(
    "git",
    ["-C", directory, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  if (result.status !== 0) return null;
  const commonDirectory = result.stdout.trim();
  return path.basename(commonDirectory) === ".git" ? path.dirname(commonDirectory) : null;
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

export function loadProjectConfig(projectRoot: string): ProjectConfigFile {
  const projectConfigPath = path.join(projectRoot, PROJECT_CONFIG_RELATIVE_PATH);
  const config = JSON.parse(fs.readFileSync(projectConfigPath, "utf8")) as ProjectConfigFile;
  if (config.schemaVersion !== 1) {
    throw new Error(`Unsupported simulator fleet project schema in ${projectConfigPath}`);
  }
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

export function xcodeDeveloperDirectory(xcodePath: string, projectRoot: string): string {
  const resolved = path.resolve(projectRoot, xcodePath.replace(/^~(?=$|\/)/, os.homedir()));
  return resolved.endsWith(".app") ? path.join(resolved, "Contents", "Developer") : resolved;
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

export function isAppEnvironment(value: unknown): value is AppEnvironment {
  return typeof value === "string" && APP_ENVIRONMENTS.includes(value as AppEnvironment);
}

export function isBuildMode(value: unknown): value is BuildMode {
  return typeof value === "string" && BUILD_MODES.includes(value as BuildMode);
}

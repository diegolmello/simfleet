import os from "node:os";
import path from "node:path";
import { ProjectRegistry, type BundleEnvValues, type Project } from "./project";
import type { AppEnvironment, BuildMode, Framework, NativeShell, Variant } from "./project-config";

export {
  LANE_POOL_KEYS,
  projectLanesReader,
  type LanesConfig,
  APP_ENVIRONMENTS,
  BUILD_MODES,
  PROJECT_CONFIG_RELATIVE_PATH,
  isAppEnvironment,
  isBuildMode,
  loadProjectConfig,
  renderEnvTemplate,
  resolveProjectRoot,
  xcodeDeveloperDirectory,
  type AppEnvironment,
  type BuildMode,
  type EnvTemplate,
  type Framework,
  type NativeShell,
  type ProjectConfigFile,
  type Variant,
} from "./project-config";

export const PROJECTS = new ProjectRegistry();

export const DEFAULT_PROJECT = PROJECTS.forWorktree(
  process.env.SIM_FLEET_PROJECT_ROOT || process.cwd(),
);

export const PROJECT_ROOT = DEFAULT_PROJECT.root;
export const PROJECT_CONFIG = DEFAULT_PROJECT.config;

export function projectLanes(project: Project = DEFAULT_PROJECT) {
  return project.readLanes();
}

export const FRAMEWORK: Framework = DEFAULT_PROJECT.framework;

/**
 * Native shells are shared by every runtime environment. Environment-specific
 * API keys and endpoints belong to the JS bundle served by a lane, so changing
 * staging/preprod/production must never force a native build.
 */
export const NATIVE_SHELLS: Record<BuildMode, NativeShell> = DEFAULT_PROJECT.nativeShells;

export function androidPackageFor(mode: BuildMode): string {
  return DEFAULT_PROJECT.androidPackageFor(mode);
}

/**
 * Bundle identifiers are stable native identities, never worktree identities.
 * Worktree isolation comes from assigning one device and Metro port per lane.
 */
export const VARIANTS: Record<AppEnvironment, Record<BuildMode, Variant>> = DEFAULT_PROJECT.variants;

export const FLEET_CONFIG = {
  host: "127.0.0.1",
  dashboardPort: Number(process.env.SIM_FLEET_UI_PORT || 8790),
  browserControlPort: Number(process.env.SIM_FLEET_CONTROL_PORT || 8421),
  metroMaxWorkers: Number(process.env.SIM_FLEET_METRO_WORKERS || 1),
  minFreeDiskGb: Number(process.env.SIM_FLEET_MIN_FREE_GB ?? 15),
  stateDirectory: process.env.SIM_FLEET_STATE_DIR
    ? path.resolve(process.env.SIM_FLEET_STATE_DIR)
    : path.join(os.homedir(), "Library", "Application Support", "simfleet"),
  /**
   * A server with its own state folder (a test instance beside the shared one) sees none of the
   * shared server's lanes or claims, so it leaves alone every device it did not boot itself.
   */
  managesUnbootedDevices: !process.env.SIM_FLEET_STATE_DIR,
  simslimProfilePath: DEFAULT_PROJECT.simslimProfilePath,
  screenshotRefreshMs: 4000,
} as const;

export function legacyStateDirectory(project: Pick<Project, "config" | "name">): string {
  return path.join(
    os.homedir(),
    "Library",
    "Application Support",
    project.config.stateDirectoryName || `${project.name} Sim Fleet`,
  );
}

export function projectXcodeDeveloperDirectory(): string | null {
  return DEFAULT_PROJECT.xcodeDeveloperDirectory();
}

/** Project-declared environment for a Metro server or embedded bundle. */
export function projectBundleEnv(values: BundleEnvValues): Record<string, string> {
  return DEFAULT_PROJECT.bundleEnv(values);
}

export function getVariant(environment: AppEnvironment, mode: BuildMode): Variant {
  return DEFAULT_PROJECT.getVariant(environment, mode);
}

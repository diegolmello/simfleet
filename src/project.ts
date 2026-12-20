import fs from "node:fs";
import path from "node:path";
import {
  APP_ENVIRONMENTS,
  BUILD_MODES,
  PROJECT_CONFIG_RELATIVE_PATH,
  loadProjectConfig,
  projectLanesReader,
  renderEnvTemplate,
  resolveProjectRoot,
  xcodeDeveloperDirectory,
  type AppEnvironment,
  type BuildMode,
  type Framework,
  type NativeShell,
  type ProjectConfigFile,
  type Variant,
} from "./project-config";

export type BundleEnvValues = {
  environment: AppEnvironment;
  mode: BuildMode;
  port: number | "embedded";
};

export type Project = {
  root: string;
  name: string;
  config: ProjectConfigFile;
  framework: Framework;
  readLanes: ReturnType<typeof projectLanesReader>;
  nativeShells: Record<BuildMode, NativeShell>;
  variants: Record<AppEnvironment, Record<BuildMode, Variant>>;
  simslimProfilePath: string | null;
  getVariant(environment: AppEnvironment, mode: BuildMode): Variant;
  androidPackageFor(mode: BuildMode): string;
  bundleEnv(values: BundleEnvValues): Record<string, string>;
  xcodeDeveloperDirectory(): string | null;
};

export function projectFromConfig(
  root: string,
  config: ProjectConfigFile,
  readLanes = projectLanesReader(root, config.lanes),
): Project {
  const nativeShells: Record<BuildMode, NativeShell> = {
    debug: config.nativeShells.debug,
    release: config.nativeShells.release,
  };
  const variants = Object.fromEntries(
    APP_ENVIRONMENTS.map((environment) => [
      environment,
      Object.fromEntries(
        BUILD_MODES.map((mode) => [
          mode,
          { ...nativeShells[mode], portRange: config.environments[environment].portRange },
        ]),
      ),
    ]),
  ) as unknown as Record<AppEnvironment, Record<BuildMode, Variant>>;

  return {
    root,
    name: config.projectName,
    readLanes,
    config,
    framework: config.framework || "expo",
    nativeShells,
    variants,
    simslimProfilePath: config.simslimProfile ? path.resolve(root, config.simslimProfile) : null,
    getVariant: (environment, mode) => variants[environment][mode],
    androidPackageFor: (mode) => nativeShells[mode].androidPackage || nativeShells[mode].bundleId,
    bundleEnv: (values) => ({
      ...renderEnvTemplate(config.metro?.env, values),
      ...renderEnvTemplate(config.metro?.modeEnv?.[values.mode], values),
    }),
    xcodeDeveloperDirectory: () => {
      const xcodePath = config.ios?.xcodePath;
      if (!xcodePath) return null;
      const developerDirectory = xcodeDeveloperDirectory(xcodePath, root);
      if (!fs.existsSync(path.join(developerDirectory, "usr", "bin", "xcodebuild"))) {
        throw new Error(
          `ios.xcodePath in ${PROJECT_CONFIG_RELATIVE_PATH} names ${xcodePath}, which has no xcodebuild at ${developerDirectory}`,
        );
      }
      return developerDirectory;
    },
  };
}

export class ProjectResolutionError extends Error {}

export type ProjectRegistryOptions = {
  defaultStart?: string | null;
  resolveRoot?: (start: string) => string;
  load?: (root: string) => ProjectConfigFile;
  configMtime?: (root: string) => number | null;
};

type LoadedProject = { project: Project; configMtimeMs: number };

function canonicalPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function projectConfigMtime(root: string): number | null {
  try {
    return fs.statSync(path.join(root, PROJECT_CONFIG_RELATIVE_PATH)).mtimeMs;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ProjectRegistry {
  private readonly defaultStart: string | null;
  private readonly resolveRoot: (start: string) => string;
  private readonly load: (root: string) => ProjectConfigFile;
  private readonly configMtime: (root: string) => number | null;
  private readonly rootsByWorktree = new Map<string, string>();
  private readonly loadedProjects = new Map<string, LoadedProject>();
  private readonly loadErrors = new Map<string, string>();

  constructor(options: ProjectRegistryOptions = {}) {
    this.defaultStart =
      options.defaultStart === undefined
        ? process.env.SIM_FLEET_PROJECT_ROOT || process.cwd()
        : options.defaultStart;
    this.resolveRoot = options.resolveRoot ?? resolveProjectRoot;
    this.load = options.load ?? loadProjectConfig;
    this.configMtime = options.configMtime ?? projectConfigMtime;
  }

  forWorktree(worktreePath: string): Project {
    const worktree = canonicalPath(worktreePath);
    const cachedRoot = this.rootsByWorktree.get(worktree);
    if (cachedRoot) {
      try {
        return this.forRoot(cachedRoot);
      } catch (error) {
        this.rootsByWorktree.delete(worktree);
        throw error;
      }
    }
    let root: string;
    try {
      root = canonicalPath(this.resolveRoot(worktree));
    } catch (error) {
      throw new ProjectResolutionError(errorMessage(error));
    }
    const project = this.forRoot(root);
    this.rootsByWorktree.set(worktree, project.root);
    return project;
  }

  forRoot(projectRoot: string): Project {
    const root = canonicalPath(projectRoot);
    const configMtimeMs = this.configMtime(root);
    const loaded = this.loadedProjects.get(root);
    if (configMtimeMs === null) {
      this.loadedProjects.delete(root);
      throw new ProjectResolutionError(`No ${PROJECT_CONFIG_RELATIVE_PATH} found in ${root}`);
    }
    if (loaded && loaded.configMtimeMs === configMtimeMs) return loaded.project;
    try {
      const project = projectFromConfig(root, this.load(root), loaded?.project.readLanes);
      this.loadedProjects.set(root, { project, configMtimeMs });
      this.loadErrors.delete(root);
      return project;
    } catch (error) {
      this.loadErrors.set(root, errorMessage(error));
      if (loaded) return loaded.project;
      throw new ProjectResolutionError(errorMessage(error));
    }
  }

  forLane(lane: { projectRoot?: string; worktreePath: string }): Project {
    return lane.projectRoot ? this.forRoot(lane.projectRoot) : this.forWorktree(lane.worktreePath);
  }

  defaultProject(): Project | null {
    if (!this.defaultStart) return null;
    try {
      return this.forWorktree(this.defaultStart);
    } catch (error) {
      if (error instanceof ProjectResolutionError) return null;
      throw error;
    }
  }

  known(): Project[] {
    const defaultProject = this.defaultProject();
    const others = [...this.loadedProjects.values()]
      .map(({ project }) => project)
      .filter((project) => project.root !== defaultProject?.root);
    return defaultProject ? [defaultProject, ...others] : others;
  }

  errors(): Array<{ root: string; error: string }> {
    return [...this.loadErrors].map(([root, error]) => ({ root, error }));
  }
}

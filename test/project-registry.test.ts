import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { projectLanes } from "../src/config";
import { loadProjectConfig, resolveProjectRoot } from "../src/project-config";
import { ProjectRegistry, ProjectResolutionError, projectFromConfig } from "../src/project";

const alphaRoot = fs.realpathSync(path.join(import.meta.dir, "fixtures", "alpha"));
const betaRoot = fs.realpathSync(path.join(import.meta.dir, "fixtures", "beta"));

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-project-")));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function writeProject(root: string, projectName: string): string {
  const configPath = path.join(root, ".sim-fleet", "project.json");
  const config = JSON.parse(
    fs.readFileSync(path.join(alphaRoot, ".sim-fleet", "project.json"), "utf8"),
  );
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({ ...config, projectName }));
  return configPath;
}

function touchLater(file: string, secondsLater: number): void {
  const later = new Date(Date.now() + secondsLater * 1000);
  fs.utimesSync(file, later, later);
}

function git(directory: string, ...args: string[]): void {
  const result = spawnSync("git", ["-C", directory, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
}

describe("projectFromConfig", () => {
  test("derives variants, packages and bundle environment from one project file", () => {
    const alpha = projectFromConfig(alphaRoot, loadProjectConfig(alphaRoot));

    expect(alpha.name).toBe("fixture");
    expect(alpha.framework).toBe("expo");
    expect(alpha.androidPackageFor("debug")).toBe("com.example.fixture.dev");
    expect(alpha.androidPackageFor("release")).toBe("com.example.fixture.android");
    expect(alpha.getVariant("staging", "release")).toMatchObject({
      bundleId: "com.example.fixture",
      portRange: [8200, 8299],
    });
    expect(alpha.bundleEnv({ environment: "staging", mode: "debug", port: 8123 })).toEqual({
      APP_ENV: "staging",
      METRO_PORT_ECHO: "8123",
      APP_VARIANT: "dev",
    });
    expect(alpha.simslimProfilePath).toBeNull();
    expect(alpha.xcodeDeveloperDirectory()).toBeNull();
  });

  test("keeps a second project's framework and profile apart from the first", () => {
    const beta = projectFromConfig(betaRoot, loadProjectConfig(betaRoot));

    expect(beta.framework).toBe("react-native");
    expect(beta.simslimProfilePath).toBe(path.join(betaRoot, "profiles", "beta.json"));
    expect(beta.getVariant("development", "debug").portRange).toEqual([8100, 8199]);
    expect(beta.bundleEnv({ environment: "development", mode: "debug", port: 8100 })).toEqual({});
  });
});

describe("ProjectRegistry", () => {
  test("resolves each worktree to its own project and resolves a worktree only once", () => {
    let resolutions = 0;
    const registry = new ProjectRegistry({
      defaultStart: alphaRoot,
      resolveRoot: (start) => {
        resolutions += 1;
        return resolveProjectRoot(start);
      },
    });

    expect(registry.forWorktree(path.join(alphaRoot, ".sim-fleet")).name).toBe("fixture");
    expect(registry.forWorktree(path.join(alphaRoot, ".sim-fleet")).name).toBe("fixture");
    expect(registry.forWorktree(betaRoot).name).toBe("beta");
    expect(resolutions).toBe(2);
    expect(registry.known().map((project) => project.root)).toEqual([alphaRoot, betaRoot]);
  });

  test("a One project's pool edits and fallback never change another project's pool", () => {
    const oneRoot = temporaryDirectory();
    const nativeRoot = temporaryDirectory();
    const oneFile = writeProject(oneRoot, "one");
    const nativeFile = writeProject(nativeRoot, "native");
    const registry = new ProjectRegistry({ defaultStart: nativeRoot });
    const one = { ...loadProjectConfig(oneRoot), framework: "one" };
    const native = { ...loadProjectConfig(nativeRoot), framework: "react-native" };
    const original = { iosSimulators: ["iPhone 17"] };
    const updated = { iosSimulators: ["iPhone 16"] };
    const separate = { iosSimulators: ["iPhone 15"] };
    fs.writeFileSync(oneFile, JSON.stringify({ ...one, lanes: original }));
    fs.writeFileSync(nativeFile, JSON.stringify({ ...native, lanes: separate }));

    expect(registry.forRoot(oneRoot).framework).toBe("one");
    expect(projectLanes(registry.forRoot(oneRoot))).toEqual(original);
    expect(projectLanes(registry.forRoot(nativeRoot))).toEqual(separate);

    fs.writeFileSync(oneFile, JSON.stringify({ ...one, lanes: updated }));
    touchLater(oneFile, 10);
    expect(projectLanes(registry.forRoot(oneRoot))).toEqual(updated);
    fs.writeFileSync(oneFile, JSON.stringify(one));
    touchLater(oneFile, 20);
    expect(projectLanes(registry.forRoot(oneRoot))).toEqual(updated);
    expect(projectLanes(registry.forRoot(nativeRoot))).toEqual(separate);
  });

  test("resolves a linked worktree without a project file to its main checkout", () => {
    const mainCheckout = temporaryDirectory();
    git(mainCheckout, "init", "-q");
    fs.writeFileSync(path.join(mainCheckout, "README.md"), "main\n");
    git(mainCheckout, "add", "README.md");
    git(mainCheckout, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    writeProject(mainCheckout, "main-checkout");
    const linkedWorktree = path.join(temporaryDirectory(), "feature");
    git(mainCheckout, "worktree", "add", "-q", linkedWorktree);

    const project = new ProjectRegistry({ defaultStart: null }).forWorktree(linkedWorktree);

    expect(project.name).toBe("main-checkout");
    expect(project.root).toBe(mainCheckout);
  });

  test("reloads a project when its file changes and keeps the last good one when an edit breaks it", () => {
    const root = temporaryDirectory();
    const configPath = writeProject(root, "first");
    const registry = new ProjectRegistry({ defaultStart: null });

    expect(registry.forRoot(root).name).toBe("first");

    writeProject(root, "second");
    touchLater(configPath, 10);
    expect(registry.forRoot(root).name).toBe("second");

    fs.writeFileSync(configPath, "{ not json");
    touchLater(configPath, 20);
    expect(registry.forRoot(root).name).toBe("second");
    expect(registry.errors()).toEqual([{ root, error: expect.any(String) }]);

    writeProject(root, "third");
    touchLater(configPath, 30);
    expect(registry.forRoot(root).name).toBe("third");
    expect(registry.errors()).toEqual([]);
  });

  test("fails a project that never loaded, and a worktree outside every project", () => {
    const brokenRoot = temporaryDirectory();
    fs.mkdirSync(path.join(brokenRoot, ".sim-fleet"));
    fs.writeFileSync(path.join(brokenRoot, ".sim-fleet", "project.json"), "{ not json");
    const registry = new ProjectRegistry({ defaultStart: null });

    expect(() => registry.forRoot(brokenRoot)).toThrow(ProjectResolutionError);
    expect(() => registry.forWorktree(temporaryDirectory())).toThrow(ProjectResolutionError);
  });

  test("has no default project outside a project, and none when no default is set", () => {
    expect(new ProjectRegistry({ defaultStart: temporaryDirectory() }).defaultProject()).toBeNull();
    expect(new ProjectRegistry({ defaultStart: null }).defaultProject()).toBeNull();
    expect(new ProjectRegistry({ defaultStart: alphaRoot }).defaultProject()?.root).toBe(alphaRoot);
  });

  test("finds a lane's project from its recorded root before its worktree", () => {
    const registry = new ProjectRegistry({ defaultStart: null });

    expect(registry.forLane({ projectRoot: betaRoot, worktreePath: alphaRoot }).name).toBe("beta");
    expect(registry.forLane({ worktreePath: alphaRoot }).name).toBe("fixture");
  });
});

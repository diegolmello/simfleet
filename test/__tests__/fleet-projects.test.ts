import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { additionalProjectRoots, FleetProjects } from "../../src/fleet-projects";
import { ProjectRegistry, ProjectResolutionError } from "../../src/project";

let directory: string;
const configuredRoots = process.env.SIM_FLEET_PROJECT_ROOTS;

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-roots-")));
  delete process.env.SIM_FLEET_PROJECT_ROOTS;
});

afterEach(() => {
  if (configuredRoots === undefined) delete process.env.SIM_FLEET_PROJECT_ROOTS;
  else process.env.SIM_FLEET_PROJECT_ROOTS = configuredRoots;
  fs.rmSync(directory, { recursive: true, force: true });
});

function git(root: string, ...args: string[]) {
  execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
}

function checkout(name: string) {
  const root = path.join(directory, name);
  fs.mkdirSync(root);
  git(root, "init", "-q");
  git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init");
  return root;
}

function link(root: string, name: string) {
  const linked = path.join(directory, name);
  git(root, "worktree", "add", "--detach", "-q", linked);
  return linked;
}

function configure(root: string, fixture: string) {
  fs.cpSync(path.join(import.meta.dir, "../fixtures", fixture, ".sim-fleet"), path.join(root, ".sim-fleet"), { recursive: true });
}

describe("additional projects", () => {
  test("combines the optional state file and environment without duplicates", () => {
    expect(additionalProjectRoots(directory)).toEqual([]);
    fs.writeFileSync(path.join(directory, "projects.json"), JSON.stringify(["/alpha", "/beta"]));
    process.env.SIM_FLEET_PROJECT_ROOTS = ["/beta", "/gamma"].join(path.delimiter);
    expect(additionalProjectRoots(directory)).toEqual(["/alpha", "/beta", "/gamma"]);
  });

  test("refuses malformed files and relative paths", () => {
    const file = path.join(directory, "projects.json");
    for (const roots of [{}, [1], ["relative"]]) {
      fs.writeFileSync(file, JSON.stringify(roots));
      expect(() => additionalProjectRoots(directory)).toThrow("projects.json");
    }
    fs.writeFileSync(file, "[]");
    process.env.SIM_FLEET_PROJECT_ROOTS = "relative";
    expect(() => additionalProjectRoots(directory)).toThrow("SIM_FLEET_PROJECT_ROOTS");
  });
});

describe("FleetProjects", () => {
  test("a removed checkout leaves other projects available before and after restart", () => {
    const alpha = checkout("alpha");
    const beta = checkout("beta");
    configure(alpha, "alpha");
    configure(beta, "beta");
    const registry = new ProjectRegistry({ defaultStart: alpha });
    const primary = registry.forRoot(alpha);
    const projects = new FleetProjects(registry, primary, [beta]);
    fs.renameSync(beta, path.join(directory, "moved"));
    expect(projects.all()).toEqual([primary]);
    expect(new FleetProjects(registry, primary, [beta]).all()).toEqual([primary]);
  });

  test("routes by Git checkout in either direction even if only a linked worktree has config", () => {
    const alpha = checkout("alpha");
    const beta = checkout("beta");
    const linked = link(beta, "beta-linked");
    configure(alpha, "alpha");
    configure(linked, "beta");
    const registry = new ProjectRegistry({ defaultStart: alpha });
    const projects = new FleetProjects(registry, registry.forRoot(alpha), [linked, alpha]);
    expect(projects.all().map((project) => project.root)).toEqual([alpha, linked]);
    expect(projects.forWorktree(beta).root).toBe(linked);
    expect(projects.forWorktree(linked).root).toBe(linked);
    expect(projects.forRoot(linked).name).toBe("beta");
    expect(() => projects.forRoot(beta)).toThrow(ProjectResolutionError);
    const second = link(beta, "second");
    expect(projects.forWorktree(second).root).toBe(linked);
    const reverse = new FleetProjects(registry, registry.forRoot(linked), [alpha]);
    expect(reverse.forWorktree(second).root).toBe(linked);
    expect(reverse.forWorktree(link(alpha, "alpha-linked")).root).toBe(alpha);
  });

  test("rejects another repo, nested directories, and copied Git pointers", () => {
    const alpha = checkout("alpha");
    const beta = checkout("beta");
    configure(alpha, "alpha");
    configure(beta, "beta");
    const registry = new ProjectRegistry({ defaultStart: alpha });
    registry.forRoot(beta);
    const projects = new FleetProjects(registry, registry.forRoot(alpha), []);
    expect(() => projects.forRoot(beta)).toThrow(ProjectResolutionError);
    expect(() => projects.forWorktree(beta)).toThrow(ProjectResolutionError);
    expect(() => projects.forWorktree(path.join(alpha, ".sim-fleet"))).toThrow(ProjectResolutionError);
    const linked = link(alpha, "linked");
    const copied = path.join(directory, "copied");
    fs.mkdirSync(copied);
    fs.copyFileSync(path.join(linked, ".git"), path.join(copied, ".git"));
    expect(() => projects.forWorktree(copied)).toThrow(ProjectResolutionError);
  });
});

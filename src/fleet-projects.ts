import fs from "node:fs";
import path from "node:path";
import { ProjectResolutionError, type Project, type ProjectRegistry } from "./project";

const { mainCheckoutFor } = require("./git-checkout.cjs") as {
  mainCheckoutFor: (directory: string) => string | null;
};

function absoluteRoots(roots: unknown, source: string): string[] {
  if (!Array.isArray(roots) || !roots.every((root) => typeof root === "string" && path.isAbsolute(root))) {
    throw new ProjectResolutionError(`${source} must contain absolute project paths`);
  }
  return roots;
}

export function additionalProjectRoots(stateDirectory: string): string[] {
  const file = path.join(stateDirectory, "projects.json");
  const roots: string[] = [];
  if (fs.existsSync(file)) {
    try {
      roots.push(...absoluteRoots(JSON.parse(fs.readFileSync(file, "utf8")), file));
    } catch (error) {
      throw new ProjectResolutionError(`Cannot load ${file}: ${error}`);
    }
  }
  const environment = process.env.SIM_FLEET_PROJECT_ROOTS;
  if (environment) roots.push(...absoluteRoots(environment.split(path.delimiter), "SIM_FLEET_PROJECT_ROOTS"));
  return [...new Set(roots)];
}

function canonical(directory: string): string {
  try {
    return fs.realpathSync(directory);
  } catch {
    throw new ProjectResolutionError(`Unknown project path: ${directory}`);
  }
}

function gitPointer(file: string): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 4096) return;
  return fs.readFileSync(file, "utf8").trim();
}

export class FleetProjects {
  private readonly roots = new Set<string>();
  private readonly rootsByCheckout = new Map<string, string>();

  constructor(private readonly registry: ProjectRegistry, primary: Project, additionalRoots: string[]) {
    this.register(primary);
    for (const root of additionalRoots) {
      if (!fs.existsSync(root)) {
        console.warn(`Skipping missing SimFleet project: ${root}`);
        continue;
      }
      this.register(registry.forWorktree(root));
    }
  }

  private register(project: Project): void {
    if (this.roots.has(project.root)) return;
    const checkout = canonical(mainCheckoutFor(project.root) ?? project.root);
    const previous = this.rootsByCheckout.get(checkout);
    if (previous) {
      throw new ProjectResolutionError(`Both ${project.root} and ${previous} configure ${checkout}`);
    }
    this.roots.add(project.root);
    this.rootsByCheckout.set(checkout, project.root);
  }

  all(): Project[] {
    return [...this.roots].filter((root) => fs.existsSync(root)).map((root) => this.registry.forRoot(root));
  }

  forRoot(root: string): Project {
    const resolved = canonical(root);
    if (!this.roots.has(resolved)) throw new ProjectResolutionError(`Unregistered project: ${root}`);
    return this.registry.forRoot(resolved);
  }

  forWorktree(worktree: string): Project {
    const resolved = canonical(worktree);
    const root = this.rootsByCheckout.get(resolved);
    if (root) return this.registry.forRoot(root);
    const pointer = path.join(resolved, ".git");
    const gitdir = gitPointer(pointer);
    if (gitdir?.startsWith("gitdir: ")) {
      const metadata = canonical(path.resolve(resolved, gitdir.slice(8)));
      const checkout = path.resolve(metadata, "../../..");
      const registered = this.rootsByCheckout.get(checkout);
      if (registered && path.dirname(metadata) === path.join(checkout, ".git", "worktrees")) {
        const backreference = gitPointer(path.join(metadata, "gitdir"));
        if (backreference && canonical(path.resolve(metadata, backreference)) === pointer) {
          return this.registry.forRoot(registered);
        }
      }
    }
    throw new ProjectResolutionError(`Unregistered worktree: ${worktree}`);
  }
}

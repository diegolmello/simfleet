import type { Status, Worktree } from "./types";

export function projectConfig(status: Status, root?: string) {
  return status.projects?.find((project) => project.root === root) ?? status.config;
}

export function worktreeLabel(status: Status, worktree: Worktree): string {
  if (!status.projects || status.projects.length < 2) return worktree.branch;
  const project = status.projects.find(({ root }) => root === worktree.projectRoot);
  return project ? `${project.name} · ${worktree.branch}` : worktree.branch;
}

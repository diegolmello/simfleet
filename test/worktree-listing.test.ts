import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_PROJECT } from "../src/config";
import { getWorktrees } from "../src/system";

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

let root: string;
let mainCheckout: string;
let featureCheckout: string;
let detachedCheckout: string;

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-worktrees-")));
  mainCheckout = path.join(root, "main");
  featureCheckout = path.join(root, "feature");
  detachedCheckout = path.join(root, "detached");
  fs.mkdirSync(mainCheckout);
  git(mainCheckout, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(mainCheckout, "tracked.txt"), "one\n");
  git(mainCheckout, "add", "tracked.txt");
  git(mainCheckout, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "init");
  git(mainCheckout, "worktree", "add", "-q", "-b", "feat/tray", featureCheckout);
  git(mainCheckout, "worktree", "add", "-q", "--detach", detachedCheckout);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("worktree listing", () => {
  test("lists every worktree with the branch it has checked out", async () => {
    expect(await getWorktrees({ ...DEFAULT_PROJECT, root: mainCheckout })).toEqual([
      { path: detachedCheckout, branch: "detached" },
      { path: featureCheckout, branch: "feat/tray" },
      { path: mainCheckout, branch: "main" },
    ]);
  });
});

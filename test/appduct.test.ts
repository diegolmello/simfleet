import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { parseAppductDaemons, staleAppductDaemons } from "../src/appduct";

describe("appduct daemons", () => {
  test("parse global and worktree-local daemons with their state directories", () => {
    const listing = [
      "  224 /opt/homebrew/Cellar/node/26.3.1/bin/node /opt/homebrew/lib/node_modules/appduct/bin.js daemon run PWD=/w/one HOME=/h",
      " 7907 node /w/two/node_modules/appduct/bin.js daemon run APPDUCT_STATE_DIR=/var/tmp/state PWD=/w/two",
      " 8001 node /opt/homebrew/bin/appduct daemon run",
    ].join("\n");
    expect(parseAppductDaemons(listing)).toEqual([
      { pid: 224, stateDir: path.join(os.homedir(), ".appduct") },
      { pid: 7907, stateDir: "/var/tmp/state" },
      { pid: 8001, stateDir: path.join(os.homedir(), ".appduct") },
    ]);
  });

  test("ignore appduct commands that are not the daemon", () => {
    const listing = [
      "16308 node /opt/homebrew/bin/appduct mcp --scheme rocketchat",
      "16400 node /opt/homebrew/bin/appduct daemon status",
      "16500 grep appduct daemon run",
    ].join("\n");
    expect(parseAppductDaemons(listing)).toEqual([]);
  });

  test("stop only daemons whose worktree or state directory is gone", () => {
    const existing = new Set(["/w/live", "/state/live"]);
    const daemons = [
      { pid: 1, worktreePath: "/w/live", stateDir: "/state/live" },
      { pid: 2, worktreePath: "/w/deleted", stateDir: "/state/live" },
      { pid: 3, worktreePath: "/w/live", stateDir: "/state/deleted" },
      { pid: 4, worktreePath: null, stateDir: "/state/live" },
    ];
    expect(staleAppductDaemons(daemons, (directory) => existing.has(directory)).map(({ pid }) => pid)).toEqual([
      2, 3,
    ]);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cwdForPid, run } from "./system";

export type AppductDaemon = { pid: number; worktreePath: string | null; stateDir: string };

const DAEMON_COMMAND = /\/appduct(?:\/bin\.js)?\s+daemon\s+run(?:\s|$)/;
const STATE_DIR_VARIABLE = /(?:^|\s)APPDUCT_STATE_DIR=(\S+)/;
const DEFAULT_STATE_DIR = path.join(os.homedir(), ".appduct");

/** Reads `ps -axwwE -o pid=,command=` lines, whose command carries the process environment. */
export function parseAppductDaemons(psOutput: string): Omit<AppductDaemon, "worktreePath">[] {
  const daemons: Omit<AppductDaemon, "worktreePath">[] = [];
  for (const line of psOutput.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!match || !DAEMON_COMMAND.test(match[2])) continue;
    const stateDir = match[2].match(STATE_DIR_VARIABLE)?.[1] ?? DEFAULT_STATE_DIR;
    daemons.push({ pid: Number(match[1]), stateDir });
  }
  return daemons;
}

export function staleAppductDaemons(
  daemons: AppductDaemon[],
  exists: (directory: string) => boolean,
): AppductDaemon[] {
  return daemons.filter(
    (daemon) =>
      (daemon.worktreePath !== null && !exists(daemon.worktreePath)) || !exists(daemon.stateDir),
  );
}

async function appductDaemons(): Promise<AppductDaemon[]> {
  const listing = await run("ps", ["-axwwE", "-o", "pid=,command="]);
  return Promise.all(
    parseAppductDaemons(listing.stdout).map(async (daemon) => ({
      ...daemon,
      worktreePath: await cwdForPid(daemon.pid),
    })),
  );
}

export async function stopStaleAppductDaemons(): Promise<AppductDaemon[]> {
  const stale = staleAppductDaemons(await appductDaemons(), fs.existsSync);
  for (const daemon of stale) {
    try {
      process.kill(daemon.pid, "SIGTERM");
    } catch {
      // The daemon exited between the listing and the signal.
    }
  }
  return stale;
}

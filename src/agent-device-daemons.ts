import path from "node:path";
import { isProcessRunning, run } from "./system";

export type LaneAgentDeviceDaemon = { pid: number; laneId: string };

const DAEMON_SCRIPT_PATTERN = "/agent-device/dist/src/internal/daemon\\.js";
const DAEMON_COMMAND = new RegExp(`${DAEMON_SCRIPT_PATTERN}(?:\\s|$)`);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseLaneAgentDeviceDaemons(
  psOutput: string,
  laneStateRoot: string,
): LaneAgentDeviceDaemon[] {
  const laneStateDirectory = new RegExp(
    `(?:^|\\s)AGENT_DEVICE_STATE_DIR=${escapeRegExp(path.resolve(laneStateRoot))}/([^\\s/]+)(?:\\s|$)`,
  );
  const daemons: LaneAgentDeviceDaemon[] = [];
  for (const line of psOutput.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!match || !DAEMON_COMMAND.test(match[2])) continue;
    const laneId = match[2].match(laneStateDirectory)?.[1];
    if (laneId) daemons.push({ pid: Number(match[1]), laneId });
  }
  return daemons;
}

export function staleLaneAgentDeviceDaemons(
  daemons: LaneAgentDeviceDaemon[],
  activeLaneIds: ReadonlySet<string>,
): LaneAgentDeviceDaemon[] {
  return daemons.filter((daemon) => !activeLaneIds.has(daemon.laneId));
}

async function laneAgentDeviceDaemons(laneStateRoot: string): Promise<LaneAgentDeviceDaemon[]> {
  const candidates = await run("pgrep", ["-f", DAEMON_SCRIPT_PATTERN]);
  const pids = candidates.stdout.split("\n").map((pid) => pid.trim()).filter((pid) => /^\d+$/.test(pid));
  if (pids.length === 0) return [];
  const listing = await run("ps", ["-wwE", "-o", "pid=,command=", "-p", pids.join(",")]);
  return parseLaneAgentDeviceDaemons(listing.stdout, laneStateRoot);
}

function terminate(daemons: LaneAgentDeviceDaemon[]): LaneAgentDeviceDaemon[] {
  for (const daemon of daemons) {
    try {
      process.kill(daemon.pid, "SIGTERM");
    } catch {
      // The daemon exited between the listing and the signal.
    }
  }
  return daemons;
}

async function waitForExit(daemons: LaneAgentDeviceDaemon[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (daemons.some(({ pid }) => isProcessRunning(pid)) && Date.now() < deadline) {
    await Bun.sleep(50);
  }
}

export async function stopLaneAgentDeviceDaemon(
  laneStateDirectory: string,
): Promise<LaneAgentDeviceDaemon[]> {
  const daemons = await laneAgentDeviceDaemons(path.dirname(laneStateDirectory));
  const laneId = path.basename(laneStateDirectory);
  const stopped = terminate(daemons.filter((daemon) => daemon.laneId === laneId));
  await waitForExit(stopped, 5_000);
  return stopped;
}

export async function stopStaleLaneAgentDeviceDaemons(
  laneStateRoot: string,
  activeLaneIds: ReadonlySet<string>,
): Promise<LaneAgentDeviceDaemon[]> {
  const daemons = await laneAgentDeviceDaemons(laneStateRoot);
  return terminate(staleLaneAgentDeviceDaemons(daemons, activeLaneIds));
}

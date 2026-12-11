import fs from "node:fs";
import path from "node:path";
import { run } from "./system";

export type AgentDeviceRelease =
  | { laneId: string; released: true }
  | { laneId: string; released: false; error: string };

async function stopAgentDeviceDaemon(stateDirectory: string): Promise<string | null> {
  try {
    const result = await run("agent-device", ["daemon", "stop", "--state-dir", stateDirectory], {
      timeoutMs: 30_000,
    });
    return result.exitCode === 0 ? null : result.stderr.trim() || result.stdout.trim();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function releaseLaneAgentDeviceState(stateDirectory: string): Promise<AgentDeviceRelease> {
  const laneId = path.basename(stateDirectory);
  if (!fs.existsSync(stateDirectory)) return { laneId, released: true };
  const error = await stopAgentDeviceDaemon(stateDirectory);
  if (error !== null) return { laneId, released: false, error };
  fs.rmSync(stateDirectory, { recursive: true, force: true });
  return { laneId, released: true };
}

export function endedLaneStateDirectories(
  laneStateRoot: string,
  activeLaneIds: () => ReadonlySet<string>,
): string[] {
  if (!fs.existsSync(laneStateRoot)) return [];
  const laneIds = fs
    .readdirSync(laneStateRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const active = activeLaneIds();
  return laneIds.filter((laneId) => !active.has(laneId)).map((laneId) => path.join(laneStateRoot, laneId));
}

export async function releaseEndedLaneAgentDeviceStates(
  laneStateRoot: string,
  activeLaneIds: () => ReadonlySet<string>,
): Promise<AgentDeviceRelease[]> {
  return Promise.all(
    endedLaneStateDirectories(laneStateRoot, activeLaneIds).map(releaseLaneAgentDeviceState),
  );
}

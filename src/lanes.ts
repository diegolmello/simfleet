import fs from "node:fs";
import path from "node:path";
import { controls, sameAgent, type AgentIdentity } from "./identity";
import { LANE_POOL_KEYS, type LanesConfig } from "./config";
import {
  sessionPlatform,
  type DevicePlatform,
  type FleetSession,
} from "./state";

export type LaneDeviceCandidate = { id: string; name: string; state: string; runtime?: string };

export type LaneKind = "slim" | "stock" | "tablet";

export const LANE_KINDS: readonly LaneKind[] = ["slim", "stock", "tablet"];

export class LanePoolFullError extends Error {
  constructor(
    message: string,
    readonly holders: string[],
  ) {
    super(message);
  }
}

export function laneKindFor(options: { stock?: boolean; tablet?: boolean }): LaneKind {
  if (options.tablet) return "tablet";
  return options.stock ? "stock" : "slim";
}

export function lanePool(
  lanes: LanesConfig | undefined,
  platform: DevicePlatform,
  kind: LaneKind,
): string[] | undefined {
  return lanes?.[LANE_POOL_KEYS[platform][kind]];
}

export function poolKindOf(
  lanes: LanesConfig | undefined,
  platform: DevicePlatform,
  deviceName: string,
): LaneKind | null {
  return LANE_KINDS.find((kind) => lanePool(lanes, platform, kind)?.includes(deviceName)) ?? null;
}

export function devicesHeldByStockLanes(sessions: FleetSession[]): Set<string> {
  return new Set(sessions.filter((session) => session.stock).map((session) => session.simulatorUdid));
}

export type StockKeepers = {
  stockPoolNames: Set<string>;
  stockLaneDeviceIds: Set<string>;
  optedOutDeviceIds: Set<string>;
};

export function stockKeepReason(device: { id: string; name: string }, keepers: StockKeepers): string | null {
  if (keepers.stockPoolNames.has(device.name)) return "in a stock or tablet lane pool";
  if (keepers.stockLaneDeviceIds.has(device.id)) return "held by a stock or tablet lane";
  if (keepers.optedOutDeviceIds.has(device.id)) return "restored or booted stock on request, until slimmed again";
  return null;
}

export function stockPoolMembers(lanes: LanesConfig | undefined): Set<string> {
  const platforms: DevicePlatform[] = ["ios", "android"];
  return new Set(
    platforms.flatMap((platform) => [
      ...(lanePool(lanes, platform, "stock") || []),
      ...(lanePool(lanes, platform, "tablet") || []),
    ]),
  );
}

export function lanePoolCandidates(
  devices: LaneDeviceCandidate[],
  lanes: LanesConfig | undefined,
  platform: DevicePlatform,
  kind: LaneKind,
): LaneDeviceCandidate[] {
  const pool = lanePool(lanes, platform, kind);
  if (pool) {
    return newestRuntimeFirst(devices.filter((device) => pool.includes(device.name))).sort(
      (left, right) => pool.indexOf(left.name) - pool.indexOf(right.name),
    );
  }
  if (kind !== "slim") {
    throw new Error(
      `${platform} ${kind} lanes need lanes.${LANE_POOL_KEYS[platform][kind]} in project.json`,
    );
  }
  const unpooled = devices.filter((device) => poolKindOf(lanes, platform, device.name) === null);
  return platform === "ios" ? iosLaneCandidates(unpooled) : unpooled;
}

export function explicitLaneDevice(
  devices: LaneDeviceCandidate[],
  candidates: LaneDeviceCandidate[],
  lanes: LanesConfig | undefined,
  platform: DevicePlatform,
  kind: LaneKind,
  deviceId: string,
): LaneDeviceCandidate {
  const matches = (device: LaneDeviceCandidate) => device.id === deviceId || device.name === deviceId;
  const candidate = candidates.find(matches);
  if (candidate) return candidate;
  const device = devices.find(matches);
  const poolKind = device ? poolKindOf(lanes, platform, device.name) : null;
  if (poolKind) {
    const flag = poolKind === "slim" ? "without --stock or --tablet" : `with --${poolKind}`;
    throw new Error(`Device ${deviceId} is in the ${poolKind} pool; run simfleet lane up ${platform} ${flag}`);
  }
  const pool = lanePool(lanes, platform, kind);
  const allowed = pool
    ? `lanes.${LANE_POOL_KEYS[platform][kind]} (${pool.join(", ")})`
    : `the ${kind} ${platform} lane devices`;
  throw new Error(`Device ${deviceId} is not in ${allowed}`);
}

/**
 * A lane takes a device only when no other session can be using it: a booted
 * device this session already claims, or a shut-down device nobody claims.
 * A booted device nobody claims may be driven outside the fleet, so it is never taken.
 * A device that failed its health check waits for a human, so it is skipped too.
 */
export function pickLaneDevice(
  candidates: LaneDeviceCandidate[],
  caller: AgentIdentity,
  holdersOf: (deviceId: string) => AgentIdentity[],
  inLane: (deviceId: string) => boolean,
  unhealthy: (deviceId: string) => boolean = () => false,
): LaneDeviceCandidate | null {
  const available = candidates.filter(
    (candidate) => !inLane(candidate.id) && !unhealthy(candidate.id),
  );
  const claimedByCaller = available.find((candidate) => {
    const holders = holdersOf(candidate.id);
    return (
      candidate.state === "Booted" &&
      holders.length > 0 &&
      holders.every((holder) => sameAgent(holder, caller))
    );
  });
  const unclaimedShutdown = available.find(
    (candidate) => candidate.state === "Shutdown" && holdersOf(candidate.id).length === 0,
  );
  return claimedByCaller || unclaimedShutdown || null;
}

export function holdersOtherThan(
  holders: AgentIdentity[],
  caller: AgentIdentity | null,
): AgentIdentity[] {
  return holders.filter((holder) => !caller || !sameAgent(holder, caller));
}

export type LaneSlot = {
  worktreePath: string;
  platform: DevicePlatform;
  owner: AgentIdentity | null;
};

/** A lane without an owner (started from the dashboard) shares its worktree with nobody. */
export function occupiesSlot(
  lane: Pick<FleetSession, "worktreePath" | "platform" | "owner">,
  slot: LaneSlot,
): boolean {
  if (lane.worktreePath !== slot.worktreePath || sessionPlatform(lane) !== slot.platform) return false;
  if (!lane.owner || !slot.owner) return true;
  return sameAgent(lane.owner, slot.owner);
}

export function laneStopRefusal(
  laneId: string,
  owner: AgentIdentity | undefined,
  caller: AgentIdentity | null,
  ownerHoldsLease: boolean,
  fromDashboard = false,
): string | null {
  if (fromDashboard) return null;
  if (!caller) return `Stopping lane ${laneId} needs the caller's agent session identity`;
  if (owner && !controls(caller, owner) && ownerHoldsLease) {
    return `Lane ${laneId} belongs to ${owner.agent}:${owner.sessionId}`;
  }
  return null;
}

/**
 * agent-device reads a default for each device flag from AGENT_DEVICE_<FLAG>,
 * so these pin every command to the lane's device. Its state directory holds
 * sessions only, never a device selection.
 */
export function agentDeviceEnvironment(
  stateDirectory: string,
  platform: DevicePlatform,
  deviceId: string,
  serial: string | null,
): Record<string, string> {
  const device: Record<string, string> =
    platform === "ios" ? { AGENT_DEVICE_UDID: deviceId } : serial ? { AGENT_DEVICE_SERIAL: serial } : {};
  return { AGENT_DEVICE_STATE_DIR: stateDirectory, AGENT_DEVICE_PLATFORM: platform, ...device };
}

export function laneAgentDeviceStateRoot(stateRoot: string): string {
  return path.join(stateRoot, "agent-device");
}

export function agentDeviceStateDirectory(stateRoot: string, laneId: string): string {
  return path.join(laneAgentDeviceStateRoot(stateRoot), laneId);
}

export function laneAgentDeviceStateDirectory(
  lane: Pick<FleetSession, "id" | "agentDeviceStateDir">,
  stateRoot: string,
): string {
  return lane.agentDeviceStateDir ?? agentDeviceStateDirectory(stateRoot, lane.id);
}

export function agentDeviceStateRoots(
  lanes: Pick<FleetSession, "id" | "agentDeviceStateDir">[],
  stateRoot: string,
  migratedStateRoots: string[] = [],
): string[] {
  return [
    ...new Set([
      laneAgentDeviceStateRoot(stateRoot),
      ...migratedStateRoots.map(laneAgentDeviceStateRoot),
      ...lanes.map((lane) => path.dirname(laneAgentDeviceStateDirectory(lane, stateRoot))),
    ]),
  ];
}

export function createAgentDeviceStateDirectory(directory: string): string {
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

function runtimeVersion(text = ""): number[] {
  return (text.match(/\d+/g) || []).map(Number);
}

function compareVersions(left: number[], right: number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] || 0) - (right[index] || 0);
    if (difference) return difference;
  }
  return 0;
}

function newestRuntimeFirst(devices: LaneDeviceCandidate[]): LaneDeviceCandidate[] {
  return [...devices].sort(
    (left, right) =>
      compareVersions(runtimeVersion(right.runtime), runtimeVersion(left.runtime)) ||
      left.name.localeCompare(right.name),
  );
}

/** iPhones only, newest runtime first, so lanes run on the current iOS. */
export function iosLaneCandidates(simulators: LaneDeviceCandidate[]): LaneDeviceCandidate[] {
  return newestRuntimeFirst(simulators.filter((simulator) => simulator.name.startsWith("iPhone")));
}

import path from "node:path";
import { controls, isSubagent, sameAgent, type AgentIdentity } from "./identity";
import type { MetroEnv } from "./metro-env";
import type { DevicePlatform } from "./state";

export type LaneConnection = {
  laneId: string;
  deviceId: string;
  serial?: string | null;
  port: number | null;
  appId: string;
  agentDeviceEnv: Record<string, string>;
  metroEnv?: MetroEnv;
};

export function laneShellVariables(lane: LaneConnection): Record<string, string> {
  return {
    SIMFLEET_LANE_ID: lane.laneId,
    SIMFLEET_DEVICE_ID: lane.deviceId,
    ...(lane.serial ? { SIMFLEET_SERIAL: lane.serial } : {}),
    ...(lane.port === null ? {} : { RCT_METRO_PORT: String(lane.port) }),
    SIMFLEET_APP_ID: lane.appId,
    ...lane.agentDeviceEnv,
  };
}

export function shellQuote(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function shellExportLine(variables: Record<string, string>): string {
  const assignments = Object.entries(variables).map(([name, value]) => `${name}=${shellQuote(value)}`);
  return `export ${assignments.join(" ")}`;
}

export type ListedLane = {
  id: string;
  platform?: DevicePlatform;
  worktreePath: string;
  simulatorUdid: string;
  mode: string;
  port?: number | null;
  processRunning?: boolean;
  owner?: AgentIdentity;
};

export function listedLaneIsActive(lane: ListedLane): boolean {
  return lane.mode === "release" || (lane.mode === "debug" && (lane.port === null || lane.processRunning === true));
}

function callerLanes(lanes: ListedLane[], caller: AgentIdentity | null): ListedLane[] {
  if (!caller) return lanes;
  const own = lanes.filter((lane) => lane.owner && sameAgent(lane.owner, caller));
  if (own.length || isSubagent(caller)) return own;
  const controlled = lanes.filter((lane) => lane.owner && controls(caller, lane.owner));
  return controlled.length ? controlled : lanes;
}

export function worktreeLane(
  lanes: ListedLane[],
  worktreePath: string,
  platform?: DevicePlatform,
  caller: AgentIdentity | null = null,
): ListedLane {
  const worktree = path.resolve(worktreePath);
  const inWorktree = lanes.filter(
    (lane) =>
      path.resolve(lane.worktreePath) === worktree &&
      listedLaneIsActive(lane) &&
      (!platform || (lane.platform ?? "ios") === platform),
  );
  const matches = callerLanes(inWorktree, caller);
  if (matches.length === 1) return matches[0];
  const scope = platform ? `${platform} lane` : "lane";
  if (!matches.length) {
    throw new Error(`No ${scope} is up for ${worktree}; run simfleet lane up from that worktree`);
  }
  const listed = matches.map((lane) => `${lane.id} (${lane.platform ?? "ios"} ${lane.simulatorUdid})`);
  const hint = platform ? "simfleet lane list shows them" : "pass --platform ios|android";
  throw new Error(`${worktree} holds ${matches.length} ${scope}s: ${listed.join(", ")}; ${hint}`);
}

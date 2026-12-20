import fs from "node:fs";
import path from "node:path";
import { FLEET_CONFIG, type AppEnvironment, type BuildMode } from "./config";
import type { EndedLane } from "./ended-lanes";
import type { AgentIdentity } from "./identity";
import type { MetroEnv } from "./metro-env";

export type DevicePlatform = "ios" | "android";

export type FleetSession = {
  id: string;
  /** Absent on lanes recorded before Android support; those are iOS. */
  platform?: DevicePlatform;
  branch: string;
  worktreePath: string;
  /** iOS simulator UDID, or the AVD name for an Android lane. */
  simulatorUdid: string;
  environment: AppEnvironment;
  mode: BuildMode;
  bundleId: string;
  port: number | null;
  metroPid: number | null;
  logPath: string;
  startedAt: string;
  /** The agent session that started the lane; it owns the device and the Metro port. */
  owner?: AgentIdentity;
  /** The lane booted its device, so stopping the lane shuts the device down. */
  bootedByLane?: boolean;
  /** The lane runs on a stock (unslimmed) device. */
  stock?: boolean;
  tablet?: boolean;
  projectRoot?: string;
  agentDeviceStateDir?: string;
  /** Variables this lane adds to its Metro environment, over the project's metro.env. */
  metroEnv?: MetroEnv;
};

/**
 * An agent session that claimed or recently drove a device. Touches are
 * recorded automatically from CLI requests; claims are explicit and last
 * until released or until the agent session ends.
 */
export type DeviceAttachment = {
  deviceId: string;
  platform: DevicePlatform;
  agent: string;
  sessionId: string;
  source: "claim" | "touch";
  note?: string;
  firstSeenAt: string;
  lastSeenAt: string;
};

/** A device someone explicitly wants stock; auto-slim leaves it alone. */
export type SlimOptOut = { deviceId: string; platform: DevicePlatform; since: string };

/** A device the fleet booted; once nobody attends it, the fleet shuts it down. */
export type FleetBoot = { deviceId: string; platform: DevicePlatform; bootedAt: string };

/**
 * A device `lane up` found broken: a health check it could not repair, or a boot that timed out.
 * Lanes skip it until a health check passes; a successful boot also clears a boot timeout.
 */
export type UnhealthyDevice = {
  deviceId: string;
  platform: DevicePlatform;
  causes: string[];
  since: string;
  /** Absent on marks recorded before boot timeouts were tracked; those are health checks. */
  kind?: UnhealthyKind;
};

export type UnhealthyKind = "health-check" | "boot-timeout";

export type ProjectRecord = { root: string; name: string; registeredAt: string };

export type StateMigration = { from: string; projectRoot: string; at: string; sessions: string[] };

export type FleetState = {
  version: 2;
  sessions: FleetSession[];
  attachments?: DeviceAttachment[];
  slimOptOuts?: SlimOptOut[];
  fleetBoots?: FleetBoot[];
  unhealthyDevices?: UnhealthyDevice[];
  endedLanes?: EndedLane[];
  projects?: ProjectRecord[];
  migrations?: StateMigration[];
};

export const STATE_FILE_NAME = "state.json";

export function readStateFile(directory: string): FleetState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(directory, STATE_FILE_NAME), "utf8")) as {
      version?: number;
      sessions?: unknown;
    };
    if ((parsed.version === 1 || parsed.version === 2) && Array.isArray(parsed.sessions)) {
      return { ...(parsed as Omit<FleetState, "version">), version: 2 };
    }
  } catch {
    return null;
  }
  return null;
}

export function writeStateFile(directory: string, state: FleetState): void {
  fs.mkdirSync(directory, { recursive: true });
  const statePath = path.join(directory, STATE_FILE_NAME);
  const temporaryPath = `${statePath}.next`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(temporaryPath, statePath);
}

export function loadState(directory = FLEET_CONFIG.stateDirectory): FleetState {
  const state = readStateFile(directory);
  if (state) return state;
  const statePath = path.join(directory, STATE_FILE_NAME);
  if (fs.existsSync(statePath)) throw new Error(`Cannot read shared fleet state at ${statePath}`);
  return { version: 2, sessions: [] };
}

export function sessionPlatform(session: Pick<FleetSession, "platform">): DevicePlatform {
  return session.platform || "ios";
}

export function setSlimOptOut(deviceId: string, platform: DevicePlatform, optOut: boolean): void {
  updateState((state) => {
    const others = (state.slimOptOuts || []).filter((entry) => entry.deviceId !== deviceId);
    state.slimOptOuts = optOut
      ? [...others, { deviceId, platform, since: new Date().toISOString() }]
      : others;
  });
}

export function slimOptOuts(): SlimOptOut[] {
  return loadState().slimOptOuts || [];
}

export function setFleetBooted(deviceId: string, platform: DevicePlatform, booted: boolean): void {
  updateState((state) => {
    const others = (state.fleetBoots || []).filter((entry) => entry.deviceId !== deviceId);
    state.fleetBoots = booted
      ? [...others, { deviceId, platform, bootedAt: new Date().toISOString() }]
      : others;
  });
}

export function fleetBoots(): FleetBoot[] {
  return loadState().fleetBoots || [];
}

export function withUnhealthyMark(
  entries: UnhealthyDevice[],
  mark: Omit<UnhealthyDevice, "since">,
  now = new Date(),
): UnhealthyDevice[] {
  const others = entries.filter((entry) => entry.deviceId !== mark.deviceId);
  return mark.causes.length ? [...others, { ...mark, since: now.toISOString() }] : others;
}

export function withoutBootTimeout(entries: UnhealthyDevice[], deviceId: string): UnhealthyDevice[] {
  return entries.filter((entry) => entry.deviceId !== deviceId || entry.kind !== "boot-timeout");
}

export function recordDeviceHealth(
  deviceId: string,
  platform: DevicePlatform,
  causes: string[],
): void {
  updateState((state) => {
    state.unhealthyDevices = withUnhealthyMark(state.unhealthyDevices || [], {
      deviceId,
      platform,
      causes,
      kind: "health-check",
    });
  });
}

export function recordBootTimeout(deviceId: string, platform: DevicePlatform, cause: string): void {
  updateState((state) => {
    state.unhealthyDevices = withUnhealthyMark(state.unhealthyDevices || [], {
      deviceId,
      platform,
      causes: [cause],
      kind: "boot-timeout",
    });
  });
}

export function clearBootTimeout(deviceId: string): void {
  const entries = unhealthyDevices();
  const cleared = withoutBootTimeout(entries, deviceId);
  if (cleared.length === entries.length) return;
  updateState((state) => {
    state.unhealthyDevices = withoutBootTimeout(state.unhealthyDevices || [], deviceId);
  });
}

export function unhealthyDevices(): UnhealthyDevice[] {
  return loadState().unhealthyDevices || [];
}

export function endedLane(id: string): EndedLane | undefined {
  return (loadState().endedLanes || []).find((entry) => entry.id === id);
}

export function saveState(state: FleetState): void {
  writeStateFile(FLEET_CONFIG.stateDirectory, state);
}

export function updateState(mutator: (state: FleetState) => void): FleetState {
  const state = loadState();
  mutator(state);
  saveState(state);
  return state;
}

export function logPathFor(sessionId: string): string {
  const logsDirectory = path.join(FLEET_CONFIG.stateDirectory, "logs");
  fs.mkdirSync(logsDirectory, { recursive: true });
  return path.join(logsDirectory, `${sessionId}.log`);
}

import fs from "node:fs";
import path from "node:path";
import { FLEET_CONFIG, type AppEnvironment, type BuildMode } from "./config";
import type { EndedLane } from "./ended-lanes";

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
};

export type AgentIdentity = { agent: string; sessionId: string };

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

/** A device `lane up` found broken in a way it could not repair; lanes skip it until a check passes. */
export type UnhealthyDevice = {
  deviceId: string;
  platform: DevicePlatform;
  causes: string[];
  since: string;
};

type FleetState = {
  version: 1;
  sessions: FleetSession[];
  attachments?: DeviceAttachment[];
  slimOptOuts?: SlimOptOut[];
  fleetBoots?: FleetBoot[];
  unhealthyDevices?: UnhealthyDevice[];
  endedLanes?: EndedLane[];
};

const statePath = path.join(FLEET_CONFIG.stateDirectory, "state.json");

export function loadState(): FleetState {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as FleetState;
    if (parsed.version === 1 && Array.isArray(parsed.sessions)) return parsed;
  } catch {
    // A missing state file is the normal first-run case.
  }
  return { version: 1, sessions: [] };
}

export function sessionPlatform(session: FleetSession): DevicePlatform {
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

export function recordDeviceHealth(
  deviceId: string,
  platform: DevicePlatform,
  causes: string[],
): void {
  updateState((state) => {
    const others = (state.unhealthyDevices || []).filter((entry) => entry.deviceId !== deviceId);
    state.unhealthyDevices = causes.length
      ? [...others, { deviceId, platform, causes, since: new Date().toISOString() }]
      : others;
  });
}

export function unhealthyDevices(): UnhealthyDevice[] {
  return loadState().unhealthyDevices || [];
}

export function endedLane(id: string): EndedLane | undefined {
  return (loadState().endedLanes || []).find((entry) => entry.id === id);
}

export function saveState(state: FleetState): void {
  fs.mkdirSync(FLEET_CONFIG.stateDirectory, { recursive: true });
  const temporaryPath = `${statePath}.next`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(temporaryPath, statePath);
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

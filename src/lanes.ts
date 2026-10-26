import { sameAgent } from "./agents";
import type { AgentIdentity } from "./state";

export type LaneDeviceCandidate = { id: string; name: string; state: string; runtime?: string };

/**
 * A lane takes a device only when no other session can be using it: a booted
 * device this session already claims, or a shut-down device nobody claims.
 * A booted device nobody claims may be driven outside the fleet, so it is never taken.
 */
export function pickLaneDevice(
  candidates: LaneDeviceCandidate[],
  caller: AgentIdentity,
  holdersOf: (deviceId: string) => AgentIdentity[],
  inLane: (deviceId: string) => boolean,
): LaneDeviceCandidate | null {
  const available = candidates.filter((candidate) => !inLane(candidate.id));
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

const CREATED_AVD_INFIX = "_simfleet_";

/** A pool holds its configured AVDs and the copies the fleet made of them. */
export function inAvdPool(pool: string[], avd: string): boolean {
  return pool.some(
    (member) =>
      avd === member ||
      (avd.startsWith(`${member}${CREATED_AVD_INFIX}`) &&
        /^\d+$/.test(avd.slice(member.length + CREATED_AVD_INFIX.length))),
  );
}

export function nextCreatedAvdName(template: string, installed: string[]): string {
  let index = 1;
  while (installed.includes(`${template}${CREATED_AVD_INFIX}${index}`)) index += 1;
  return `${template}${CREATED_AVD_INFIX}${index}`;
}

/** iPhones only, newest runtime first, so lanes run on the current iOS. */
export function iosLaneCandidates(simulators: LaneDeviceCandidate[]): LaneDeviceCandidate[] {
  return simulators
    .filter((simulator) => simulator.name.startsWith("iPhone"))
    .sort(
      (left, right) =>
        compareVersions(runtimeVersion(right.runtime), runtimeVersion(left.runtime)) ||
        left.name.localeCompare(right.name),
    );
}

export type SimulatorRuntime = {
  identifier: string;
  platform?: string;
  version: string;
  isAvailable: boolean;
  supportedDeviceTypes?: Array<{ identifier: string; name: string; productFamily?: string }>;
};

/** The newest plain "iPhone N" on the newest iOS runtime that has one, for new lane simulators. */
export function newestIphoneSpec(
  runtimes: SimulatorRuntime[],
): { name: string; deviceTypeIdentifier: string; runtimeIdentifier: string } | null {
  const iosRuntimes = runtimes
    .filter((runtime) => runtime.platform === "iOS" && runtime.isAvailable)
    .sort((left, right) => compareVersions(runtimeVersion(right.version), runtimeVersion(left.version)));
  for (const runtime of iosRuntimes) {
    const iphones = (runtime.supportedDeviceTypes || [])
      .filter((deviceType) => /^iPhone \d+$/.test(deviceType.name))
      .sort((left, right) => compareVersions(runtimeVersion(right.name), runtimeVersion(left.name)));
    if (iphones[0]) {
      return {
        name: iphones[0].name,
        deviceTypeIdentifier: iphones[0].identifier,
        runtimeIdentifier: runtime.identifier,
      };
    }
  }
  return null;
}

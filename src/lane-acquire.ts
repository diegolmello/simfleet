import type { DeviceHealthReport } from "./device-health";
import type { LaneSlot } from "./lanes";

type OwnedLaneSlot = LaneSlot & { owner: NonNullable<LaneSlot["owner"]> };

export function createLaneAcquisitionQueue() {
  const pendingBySlot = new Map<string, Promise<void>>();
  return <Acquisition>(slot: OwnedLaneSlot, acquire: () => Promise<Acquisition>): Promise<Acquisition> => {
    const { worktreePath, platform, owner } = slot;
    const key = JSON.stringify([worktreePath, platform, owner.agent, owner.sessionId]);
    const pending = pendingBySlot.get(key) ?? Promise.resolve();
    const acquisition = pending.then(acquire);
    const settled = acquisition.then(() => undefined, () => undefined);
    pendingBySlot.set(key, settled);
    return acquisition.finally(() => {
      if (pendingBySlot.get(key) === settled) pendingBySlot.delete(key);
    });
  };
}

type LaneSession = { simulatorUdid: string };

export type ReservedLane<Session extends LaneSession> = {
  session: Session;
  needsBoot: boolean;
  reused: boolean;
};

export type LaneAcquireSteps<Session extends LaneSession> = {
  explicitDevice: boolean;
  reserve: () => Promise<ReservedLane<Session>>;
  boot: (session: Session) => Promise<void>;
  release: (session: Session) => Promise<unknown>;
  checkHealth: (session: Session) => Promise<DeviceHealthReport>;
  recordHealth: (deviceId: string, causes: string[]) => void;
  recordBootTimeout: (deviceId: string, cause: string) => void;
  isBootTimeout: (error: unknown) => boolean;
};

export type AcquiredLane<Session extends LaneSession> = {
  reserved: ReservedLane<Session>;
  health: DeviceHealthReport | null;
  skippedUnhealthy: string[];
};

export class UnhealthyLaneDeviceError extends Error {}

/**
 * Fleet devices keep whatever the previous session left, so a new lane checks
 * its device and repairs what it can before handing it out. A device that
 * times out booting or fails a check it cannot repair is marked unhealthy and
 * the lane moves to the next one; an explicit device fails instead.
 */
export async function acquireHealthyLane<Session extends LaneSession>(
  steps: LaneAcquireSteps<Session>,
): Promise<AcquiredLane<Session>> {
  const skippedUnhealthy: string[] = [];
  const skipUnhealthy = (deviceId: string, causes: string[]) => {
    const unhealthy = `${deviceId} is unhealthy: ${causes.join("; ")}`;
    if (steps.explicitDevice) throw new UnhealthyLaneDeviceError(`Device ${unhealthy}`);
    console.warn("[sim-fleet] skipping lane device;", unhealthy);
    skippedUnhealthy.push(unhealthy);
  };
  for (;;) {
    const reserved = await steps.reserve();
    const { session } = reserved;
    const deviceId = session.simulatorUdid;
    if (reserved.needsBoot) {
      try {
        await steps.boot(session);
      } catch (error) {
        await steps.release(session).catch(() => undefined);
        if (!steps.isBootTimeout(error)) throw error;
        const cause = error instanceof Error ? error.message : String(error);
        steps.recordBootTimeout(deviceId, cause);
        skipUnhealthy(deviceId, [cause]);
        continue;
      }
    }
    if (reserved.reused) return { reserved, health: null, skippedUnhealthy };
    const health = await steps.checkHealth(session);
    steps.recordHealth(deviceId, health.causes);
    if (health.healthy) return { reserved, health, skippedUnhealthy };
    await steps.release(session).catch(() => undefined);
    skipUnhealthy(deviceId, health.causes);
  }
}

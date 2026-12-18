import { describe, expect, test } from "bun:test";
import type { DeviceHealthReport } from "../src/device-health";
import { acquireHealthyLane, createLaneAcquisitionQueue, UnhealthyLaneDeviceError, type LaneAcquireSteps } from "../src/lane-acquire";

class BootTimeout extends Error {}

type Session = { simulatorUdid: string };

function healthReport(deviceId: string, causes: string[] = []): DeviceHealthReport {
  return {
    deviceId,
    platform: "android",
    healthy: causes.length === 0,
    causes,
    repaired: [],
    skipped: [],
    checkedAt: "2026-12-09T00:00:00.000Z",
  };
}

function fakeFleet(options: {
  pool: string[];
  bootTimesOut?: string[];
  bootFails?: string[];
  unhealthyCauses?: Record<string, string[]>;
  explicitDevice?: boolean;
  recordHealthFails?: boolean;
}) {
  const marks = new Map<string, { kind: string; causes: string[] }>();
  const running = new Set<string>();
  const released: string[] = [];
  const preparing = new Set<string>();
  const steps: LaneAcquireSteps<Session> = {
    explicitDevice: Boolean(options.explicitDevice),
    reserve: async () => {
      const deviceId = options.pool.find((candidate) => !marks.has(candidate) && !running.has(candidate));
      if (!deviceId) throw new Error("Every lane device is taken");
      preparing.add(deviceId);
      return { session: { simulatorUdid: deviceId }, needsBoot: true, reused: false };
    },
    boot: async ({ simulatorUdid }) => {
      running.add(simulatorUdid);
      if (options.bootTimesOut?.includes(simulatorUdid)) {
        throw new BootTimeout(`Emulator ${simulatorUdid} did not finish booting within 240s`);
      }
      if (options.bootFails?.includes(simulatorUdid)) throw new Error("avdslim start failed");
    },
    release: async ({ simulatorUdid }) => {
      if (preparing.has(simulatorUdid)) throw new Error("released while still preparing");
      running.delete(simulatorUdid);
      released.push(simulatorUdid);
    },
    checkHealth: async ({ simulatorUdid }) =>
      healthReport(simulatorUdid, options.unhealthyCauses?.[simulatorUdid]),
    finishPreparation: ({ simulatorUdid }) => preparing.delete(simulatorUdid),
    recordHealth: (deviceId, causes) => {
      if (options.recordHealthFails) throw new Error("disk full");
      if (causes.length) marks.set(deviceId, { kind: "health-check", causes });
      else marks.delete(deviceId);
    },
    recordBootTimeout: (deviceId, cause) => marks.set(deviceId, { kind: "boot-timeout", causes: [cause] }),
    isBootTimeout: (error) => error instanceof BootTimeout,
  };
  return { steps, marks, running, released, preparing };
}

describe("lane acquisition", () => {
  test("a boot timeout stops the device, marks it, and falls back to the next device", async () => {
    const fleet = fakeFleet({ pool: ["Pixel_API_36_Play", "Pixel_API_35"], bootTimesOut: ["Pixel_API_36_Play"] });
    const acquired = await acquireHealthyLane(fleet.steps);
    expect(acquired.reserved.session.simulatorUdid).toBe("Pixel_API_35");
    expect(fleet.released).toEqual(["Pixel_API_36_Play"]);
    expect(fleet.running.has("Pixel_API_36_Play")).toBe(false);
    expect(fleet.marks.get("Pixel_API_36_Play")).toEqual({
      kind: "boot-timeout",
      causes: ["Emulator Pixel_API_36_Play did not finish booting within 240s"],
    });
    expect(acquired.skippedUnhealthy).toEqual([
      "Pixel_API_36_Play is unhealthy: Emulator Pixel_API_36_Play did not finish booting within 240s",
    ]);
  });

  test("a later lane skips the device that timed out", async () => {
    const fleet = fakeFleet({ pool: ["Pixel_API_36_Play", "Pixel_API_35"], bootTimesOut: ["Pixel_API_36_Play"] });
    await acquireHealthyLane(fleet.steps);
    fleet.running.clear();
    const next = await acquireHealthyLane(fleet.steps);
    expect(next.reserved.session.simulatorUdid).toBe("Pixel_API_35");
    expect(next.skippedUnhealthy).toEqual([]);
  });

  test("an explicit device that times out fails instead of moving on, and stays marked", async () => {
    const fleet = fakeFleet({ pool: ["Pixel_API_36_Play"], bootTimesOut: ["Pixel_API_36_Play"], explicitDevice: true });
    await expect(acquireHealthyLane(fleet.steps)).rejects.toBeInstanceOf(UnhealthyLaneDeviceError);
    expect(fleet.released).toEqual(["Pixel_API_36_Play"]);
    expect(fleet.marks.get("Pixel_API_36_Play")?.kind).toBe("boot-timeout");
  });

  test("other boot failures release the lane and surface without marking the device", async () => {
    const fleet = fakeFleet({ pool: ["Pixel_API_35", "Pixel_API_34"], bootFails: ["Pixel_API_35"] });
    await expect(acquireHealthyLane(fleet.steps)).rejects.toThrow("avdslim start failed");
    expect(fleet.released).toEqual(["Pixel_API_35"]);
    expect(fleet.marks.size).toBe(0);
  });

  test("a device that fails its health check is marked and skipped", async () => {
    const fleet = fakeFleet({
      pool: ["Pixel_API_35", "Pixel_API_34"],
      unhealthyCauses: { Pixel_API_35: ["network"] },
    });
    const acquired = await acquireHealthyLane(fleet.steps);
    expect(acquired.reserved.session.simulatorUdid).toBe("Pixel_API_34");
    expect(fleet.marks.get("Pixel_API_35")).toEqual({ kind: "health-check", causes: ["network"] });
  });

  test("every reserved device finishes preparing, whether it is handed out, released or the acquisition throws", async () => {
    const handedOut = fakeFleet({ pool: ["Pixel_API_35", "Pixel_API_34"], bootTimesOut: ["Pixel_API_35"] });
    await acquireHealthyLane(handedOut.steps);
    expect(handedOut.released).toEqual(["Pixel_API_35"]);
    expect(handedOut.preparing.size).toBe(0);

    const throwing = fakeFleet({ pool: ["Pixel_API_35"], recordHealthFails: true });
    await expect(acquireHealthyLane(throwing.steps)).rejects.toThrow("disk full");
    expect(throwing.preparing.size).toBe(0);
  });

  test("when every device times out, the pool reports itself full", async () => {
    const fleet = fakeFleet({ pool: ["Pixel_API_36_Play", "Pixel_API_35"], bootTimesOut: ["Pixel_API_36_Play", "Pixel_API_35"] });
    await expect(acquireHealthyLane(fleet.steps)).rejects.toThrow("Every lane device is taken");
    expect([...fleet.marks.keys()].sort()).toEqual(["Pixel_API_35", "Pixel_API_36_Play"]);
  });
});

describe("lane slot acquisition queue", () => {
  const slot = {
    worktreePath: "/worktree",
    platform: "ios" as const,
    owner: { agent: "codex", sessionId: "session" },
  };

  test.each([true, false])("a repeated lane up rechecks the slot after preparation (success=%p)", async (success) => {
    const serialize = createLaneAcquisitionQueue();
    const preparation = Promise.withResolvers<void>();
    const checkingHealth = Promise.withResolvers<void>();
    let reservation: string | undefined;
    const first = serialize(slot, async () => {
      reservation = "first device";
      checkingHealth.resolve();
      await preparation.promise;
      if (!success) {
        reservation = undefined;
        throw new Error("device is unhealthy");
      }
      return reservation;
    });
    const firstOutcome = first.catch((error: unknown) => error);
    await checkingHealth.promise;

    let checkedSlot = false;
    const second = serialize({ ...slot, owner: { ...slot.owner } }, async () => {
      checkedSlot = true;
      return reservation ?? "replacement device";
    });

    await serialize({ ...slot, owner: { ...slot.owner, sessionId: "elsewhere" } }, async () => {});
    const checkedBeforePreparation = checkedSlot;
    preparation.resolve();
    expect(await firstOutcome).toEqual(success ? "first device" : new Error("device is unhealthy"));
    expect(await second).toBe(success ? "first device" : "replacement device");
    expect(checkedBeforePreparation).toBe(false);
  });
});

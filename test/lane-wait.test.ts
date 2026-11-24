import { describe, expect, test } from "bun:test";
import { acquireWhenFree, type LaneAcquireAttempt } from "../src/lane-wait";

function attempts(outcomes: LaneAcquireAttempt[]) {
  let index = 0;
  return async () => outcomes[Math.min(index++, outcomes.length - 1)]!;
}

describe("lane up waiting", () => {
  test("acquires once a pool device frees, announcing the wait once", async () => {
    const announced: string[][] = [];
    const lane = await acquireWhenFree({
      attempt: attempts([
        { poolHolders: ["iPhone 17 (simfleet 1) in lane a"] },
        { poolHolders: ["iPhone 17 (simfleet 1) in lane a"] },
        { acquired: { laneId: "b" } },
      ]),
      timeoutSeconds: 5,
      retryIntervalMs: 1,
      onWaitStart: (holders) => announced.push(holders),
    });
    expect(lane).toEqual({ laneId: "b" });
    expect(announced).toEqual([["iPhone 17 (simfleet 1) in lane a"]]);
  });

  test("fails with the holders once the wait runs out", async () => {
    let tries = 0;
    const waiting = acquireWhenFree({
      attempt: async () => {
        tries += 1;
        return { poolHolders: ["Pixel_API_36_Play held by claude:other"] };
      },
      timeoutSeconds: 0.05,
      retryIntervalMs: 10,
      onWaitStart: () => undefined,
    });
    await expect(waiting).rejects.toThrow("Pixel_API_36_Play held by claude:other");
    expect(tries).toBeGreaterThan(1);
  });

  test("never waits when the wait is zero", async () => {
    const announced: string[][] = [];
    const waiting = acquireWhenFree({
      attempt: attempts([{ poolHolders: ["a"] }]),
      timeoutSeconds: 0,
      retryIntervalMs: 10,
      onWaitStart: (holders) => announced.push(holders),
    });
    await expect(waiting).rejects.toThrow("within 0s");
    expect(announced).toEqual([]);
  });
});

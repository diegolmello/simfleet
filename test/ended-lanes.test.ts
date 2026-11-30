import { describe, expect, test } from "bun:test";
import { KEPT_ENDED_LANES, endedLaneMessage, withEndedLane, type EndedLane } from "../src/ended-lanes";

const reaped: EndedLane = { id: "lane-1", reason: "orphaned", endedAt: "2026-11-25T22:16:52.233Z" };

describe("ended lanes", () => {
  test("keep one entry per lane, the latest ending last", () => {
    const stoppedAgain: EndedLane = { ...reaped, reason: "stopped", endedAt: "2026-11-26T10:00:00.000Z" };
    const other: EndedLane = { id: "lane-2", reason: "lease-expired", endedAt: "2026-11-25T23:00:00.000Z" };
    expect(withEndedLane(withEndedLane([reaped], other), stoppedAgain)).toEqual([other, stoppedAgain]);
  });

  test("drop the oldest entries past the kept count", () => {
    let endedLanes: EndedLane[] = [];
    for (let index = 0; index <= KEPT_ENDED_LANES; index += 1) {
      endedLanes = withEndedLane(endedLanes, { ...reaped, id: `lane-${index}` });
    }
    expect(endedLanes).toHaveLength(KEPT_ENDED_LANES);
    expect(endedLanes[0].id).toBe("lane-1");
  });

  test("say why and when the lane ended and how to get a new one", () => {
    expect(endedLaneMessage(reaped)).toBe(
      "Lane lane-1 ended at 2026-11-25T22:16:52.233Z: it was reaped because its owning agent session exited; run simfleet lane up for a new lane",
    );
  });
});

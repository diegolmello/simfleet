export type LaneEndReason = "stopped" | "orphaned" | "lease-expired" | "start-failed";

export type EndedLane = { id: string; reason: LaneEndReason; endedAt: string };

export const KEPT_ENDED_LANES = 200;

const REASON_TEXT: Record<LaneEndReason, string> = {
  stopped: "it was stopped with lane down",
  orphaned: "it was reaped because its owning agent session exited",
  "lease-expired": "it was reaped because its owning agent session sat idle past the lease",
  "start-failed": "it failed to start",
};

export function withEndedLane(endedLanes: EndedLane[], ended: EndedLane): EndedLane[] {
  return [...endedLanes.filter((entry) => entry.id !== ended.id), ended].slice(-KEPT_ENDED_LANES);
}

export function endedLaneMessage(ended: EndedLane): string {
  return `Lane ${ended.id} ended at ${ended.endedAt}: ${REASON_TEXT[ended.reason]}; run simfleet lane up for a new lane`;
}

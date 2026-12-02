export type LaneAcquireAttempt = { acquired: unknown } | { poolHolders: string[] };

export class LaneWaitTimeoutError extends Error {
  constructor(
    readonly waitedSeconds: number,
    readonly poolHolders: string[],
  ) {
    super(
      `No lane device freed within ${waitedSeconds}s; the pool is held by: ${poolHolders.join("; ")}`,
    );
  }
}

export async function acquireWhenFree(options: {
  attempt: () => Promise<LaneAcquireAttempt>;
  timeoutSeconds: number;
  retryIntervalMs: number;
  onWaitStart: (poolHolders: string[]) => void;
}): Promise<unknown> {
  const deadline = Date.now() + options.timeoutSeconds * 1000;
  let waiting = false;
  for (;;) {
    const outcome = await options.attempt();
    if ("acquired" in outcome) return outcome.acquired;
    if (Date.now() >= deadline) {
      throw new LaneWaitTimeoutError(options.timeoutSeconds, outcome.poolHolders);
    }
    if (!waiting) options.onWaitStart(outcome.poolHolders);
    waiting = true;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(options.retryIntervalMs, Math.max(0, deadline - Date.now()))),
    );
  }
}

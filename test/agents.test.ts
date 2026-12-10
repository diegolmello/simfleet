import { describe, expect, test } from "bun:test";
import { IDLE_LEASE_MS, agentHoldsLease, idlePastLease, type AgentSession } from "../src/agents";

const now = Date.parse("2026-10-26T12:00:00.000Z");

function session(status: string, idleForMs: number): AgentSession {
  return {
    kind: "claude",
    sessionId: "s",
    title: "s",
    cwd: "/tmp",
    status,
    statusUpdatedAt: new Date(now - idleForMs).toISOString(),
    pid: 1,
    startedAt: null,
    updatedAt: null,
  };
}

describe("idle lease", () => {
  test("expires once a session has been idle for the lease", () => {
    expect(idlePastLease(session("idle", IDLE_LEASE_MS), now)).toBe(true);
    expect(idlePastLease(session("idle", IDLE_LEASE_MS - 1), now)).toBe(false);
  });

  test("never expires while the session is working", () => {
    expect(idlePastLease(session("busy", 4 * IDLE_LEASE_MS), now)).toBe(false);
  });
});

describe("subagent lease", () => {
  test("follows the parent session's liveness", () => {
    const working = [{ ...session("busy", 0), sessionId: "s1" }];
    expect(agentHoldsLease({ agent: "claude", sessionId: "s1/tester" }, working)).toBe(true);
    expect(agentHoldsLease({ agent: "claude", sessionId: "s2/tester" }, working)).toBe(false);
  });
});

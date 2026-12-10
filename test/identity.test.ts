import { describe, expect, test } from "bun:test";
import { controls, isSubagent, leaseSessionId, subagentName, withSubagent } from "../src/identity";

const session = { agent: "claude", sessionId: "s1" };

describe("subagent identity", () => {
  test("appends the subagent name to its parent's session id", () => {
    expect(withSubagent(session, "ios-tester")).toEqual({ agent: "claude", sessionId: "s1/ios-tester" });
    expect(withSubagent(session, undefined)).toBe(session);
    expect(withSubagent(session, "")).toBe(session);
  });

  test("rejects a name that is not a short word", () => {
    expect(() => withSubagent(session, "two words")).toThrow("SIMFLEET_SUBAGENT");
    expect(() => withSubagent(session, "a/b")).toThrow("SIMFLEET_SUBAGENT");
    expect(() => withSubagent(session, "x".repeat(41))).toThrow("SIMFLEET_SUBAGENT");
  });

  test("refuses a session id that already holds the separator", () => {
    expect(() => withSubagent({ agent: "custom", sessionId: "team/run-1" }, "tester")).toThrow(
      "without \"/\"",
    );
  });

  test("keeps the parent's session for the lease and names the subagent", () => {
    expect(leaseSessionId("s1/ios-tester")).toBe("s1");
    expect(leaseSessionId("s1")).toBe("s1");
    expect(subagentName("s1/ios-tester")).toBe("ios-tester");
    expect(subagentName("s1")).toBeNull();
    expect(isSubagent(withSubagent(session, "tester"))).toBe(true);
    expect(isSubagent(session)).toBe(false);
  });

  test("lets a session control its subagents but not a subagent its parent or siblings", () => {
    const tester = withSubagent(session, "tester");
    const sibling = withSubagent(session, "sibling");
    expect(controls(session, tester)).toBe(true);
    expect(controls(session, session)).toBe(true);
    expect(controls(tester, session)).toBe(false);
    expect(controls(tester, sibling)).toBe(false);
    expect(controls({ agent: "claude", sessionId: "s" }, { agent: "claude", sessionId: "s1/tester" })).toBe(false);
    expect(controls({ agent: "codex", sessionId: "s1" }, tester)).toBe(false);
  });
});

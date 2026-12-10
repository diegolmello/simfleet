export type AgentIdentity = { agent: string; sessionId: string };

/**
 * A subagent shares its parent session's environment, so it names itself with
 * SIMFLEET_SUBAGENT. Its identity is the parent's session id plus that name,
 * which gives it its own lanes and claims while the parent session's liveness
 * still decides how long they are held.
 */
const SUBAGENT_SEPARATOR = "/";
const SUBAGENT_NAME_PATTERN = /^[\w.-]{1,40}$/;

export function withSubagent(identity: AgentIdentity, subagent: string | undefined): AgentIdentity {
  if (!subagent) return identity;
  if (!SUBAGENT_NAME_PATTERN.test(subagent)) {
    throw new Error(
      `SIMFLEET_SUBAGENT takes 1-40 letters, digits, ".", "_" or "-", got ${JSON.stringify(subagent)}`,
    );
  }
  return { agent: identity.agent, sessionId: `${identity.sessionId}${SUBAGENT_SEPARATOR}${subagent}` };
}

/** The session whose process and idle state decide whether this identity still holds its lease. */
export function leaseSessionId(sessionId: string): string {
  return sessionId.split(SUBAGENT_SEPARATOR, 1)[0];
}

export function subagentName(sessionId: string): string | null {
  const separator = sessionId.indexOf(SUBAGENT_SEPARATOR);
  return separator === -1 ? null : sessionId.slice(separator + 1);
}

export function sameAgent(left: AgentIdentity, right: AgentIdentity): boolean {
  return left.agent === right.agent && left.sessionId === right.sessionId;
}

/** A session controls what it owns and what its subagents own; a subagent controls only its own. */
export function controls(caller: AgentIdentity, owner: AgentIdentity): boolean {
  return (
    sameAgent(caller, owner) ||
    (caller.agent === owner.agent &&
      owner.sessionId.startsWith(`${caller.sessionId}${SUBAGENT_SEPARATOR}`))
  );
}

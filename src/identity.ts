export type AgentIdentity = { agent: string; sessionId: string };

const SUBAGENT_SEPARATOR = "/";
const SUBAGENT_NAME_PATTERN = /^[\w.-]{1,40}$/;

export function withSubagent(identity: AgentIdentity, subagent: string | undefined): AgentIdentity {
  if (!subagent) return identity;
  if (identity.sessionId.includes(SUBAGENT_SEPARATOR)) {
    throw new Error(
      `SIMFLEET_SUBAGENT needs a session id without "${SUBAGENT_SEPARATOR}", got ${JSON.stringify(identity.sessionId)}`,
    );
  }
  if (!SUBAGENT_NAME_PATTERN.test(subagent)) {
    throw new Error(
      `SIMFLEET_SUBAGENT takes 1-40 letters, digits, ".", "_" or "-", got ${JSON.stringify(subagent)}`,
    );
  }
  return { agent: identity.agent, sessionId: `${identity.sessionId}${SUBAGENT_SEPARATOR}${subagent}` };
}

export function leaseSessionId(sessionId: string): string {
  return sessionId.split(SUBAGENT_SEPARATOR, 1)[0];
}

export function subagentName(sessionId: string): string | null {
  const separator = sessionId.indexOf(SUBAGENT_SEPARATOR);
  return separator === -1 ? null : sessionId.slice(separator + 1);
}

export function isSubagent(identity: AgentIdentity): boolean {
  return identity.sessionId.includes(SUBAGENT_SEPARATOR);
}

export function sameAgent(left: AgentIdentity, right: AgentIdentity): boolean {
  return left.agent === right.agent && left.sessionId === right.sessionId;
}

export function controls(caller: AgentIdentity, owner: AgentIdentity): boolean {
  return (
    sameAgent(caller, owner) ||
    (caller.agent === owner.agent &&
      owner.sessionId.startsWith(`${caller.sessionId}${SUBAGENT_SEPARATOR}`))
  );
}

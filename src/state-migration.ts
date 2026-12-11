import fs from "node:fs";
import path from "node:path";
import { KEPT_ENDED_LANES } from "./ended-lanes";
import { readStateFile, writeStateFile, type FleetState } from "./state";

export const MIGRATED_MARKER = "MIGRATED";

export type LegacyStateSource = { directory: string; projectRoot: string; projectName: string };

export type MigrationOutcome =
  | { status: "migrated"; sessions: string[] }
  | { status: "same-directory" | "already-migrated" | "no-state" };

function newestPerKey<T>(entries: T[], key: (entry: T) => string, time: (entry: T) => string): T[] {
  const newest = new Map<string, T>();
  for (const entry of entries) {
    const current = newest.get(key(entry));
    if (!current || time(entry) > time(current)) newest.set(key(entry), entry);
  }
  return [...newest.values()];
}

export function mergeLegacyState(
  current: FleetState,
  legacy: FleetState,
  source: LegacyStateSource,
  now: Date,
): FleetState {
  const knownSessionIds = new Set(current.sessions.map((session) => session.id));
  const addedSessions = legacy.sessions
    .filter((session) => !knownSessionIds.has(session.id))
    .map((session) => ({
      ...session,
      projectRoot: session.projectRoot ?? source.projectRoot,
      agentDeviceStateDir:
        session.agentDeviceStateDir ?? path.join(source.directory, "agent-device", session.id),
    }));
  const projects = current.projects || [];
  return {
    ...current,
    version: 2,
    sessions: [...current.sessions, ...addedSessions],
    attachments: newestPerKey(
      [...(current.attachments || []), ...(legacy.attachments || [])],
      (entry) => `${entry.deviceId}\0${entry.agent}\0${entry.sessionId}`,
      (entry) => entry.lastSeenAt,
    ),
    slimOptOuts: newestPerKey(
      [...(current.slimOptOuts || []), ...(legacy.slimOptOuts || [])],
      (entry) => entry.deviceId,
      (entry) => entry.since,
    ),
    fleetBoots: newestPerKey(
      [...(current.fleetBoots || []), ...(legacy.fleetBoots || [])],
      (entry) => entry.deviceId,
      (entry) => entry.bootedAt,
    ),
    unhealthyDevices: newestPerKey(
      [...(current.unhealthyDevices || []), ...(legacy.unhealthyDevices || [])],
      (entry) => entry.deviceId,
      (entry) => entry.since,
    ),
    endedLanes: newestPerKey(
      [...(current.endedLanes || []), ...(legacy.endedLanes || [])],
      (entry) => entry.id,
      (entry) => entry.endedAt,
    )
      .sort((left, right) => left.endedAt.localeCompare(right.endedAt))
      .slice(-KEPT_ENDED_LANES),
    projects: projects.some((project) => project.root === source.projectRoot)
      ? projects
      : [
          ...projects,
          { root: source.projectRoot, name: source.projectName, registeredAt: now.toISOString() },
        ],
    migrations: [
      ...(current.migrations || []),
      {
        from: source.directory,
        projectRoot: source.projectRoot,
        at: now.toISOString(),
        sessions: addedSessions.map((session) => session.id),
      },
    ],
  };
}

export function migrateLegacyStateDirectory(
  stateDirectory: string,
  source: LegacyStateSource,
  now = new Date(),
): MigrationOutcome {
  if (path.resolve(source.directory) === path.resolve(stateDirectory)) {
    return { status: "same-directory" };
  }
  const current = readStateFile(stateDirectory) ?? { version: 2, sessions: [] };
  if (
    fs.existsSync(path.join(source.directory, MIGRATED_MARKER)) ||
    (current.migrations || []).some((migration) => migration.from === source.directory)
  ) {
    return { status: "already-migrated" };
  }
  const legacy = readStateFile(source.directory);
  if (!legacy) return { status: "no-state" };
  const merged = mergeLegacyState(current, legacy, source, now);
  writeStateFile(stateDirectory, merged);
  fs.writeFileSync(
    path.join(source.directory, MIGRATED_MARKER),
    `Merged into ${stateDirectory} at ${now.toISOString()}\n`,
  );
  return { status: "migrated", sessions: merged.migrations?.at(-1)?.sessions ?? [] };
}

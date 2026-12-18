import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

export type MetroEnv = Record<string, string>;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const FLEET_MANAGED_METRO_ENV = [
  "NODE_ENV",
  "METRO_PORT",
  "EXPO_NO_DOTENV",
  "EXPO_NO_INTERACTIVE",
  "NODE_OPTIONS",
  "TMPDIR",
] as const;

function assertLaneEnvName(name: string): void {
  if (!ENV_NAME.test(name)) {
    throw new Error(`${JSON.stringify(name)} is not an environment variable name (letters, digits, _; no leading digit)`);
  }
  if ((FLEET_MANAGED_METRO_ENV as readonly string[]).includes(name)) {
    throw new Error(`simfleet sets ${name} for Metro itself; a lane cannot override it`);
  }
}

function assertLaneEnvValue(name: string, value: string): void {
  if (value.includes("\0") || value.includes("\n")) {
    throw new Error(`${name} has a NUL or newline in its value`);
  }
}

export function parseMetroEnvAssignments(assignments: string[]): MetroEnv {
  const metroEnv: MetroEnv = {};
  for (const assignment of assignments) {
    const separator = assignment.indexOf("=");
    if (separator === -1) throw new Error(`--env takes KEY=VALUE, got ${JSON.stringify(assignment)}`);
    const name = assignment.slice(0, separator);
    const value = assignment.slice(separator + 1);
    assertLaneEnvName(name);
    assertLaneEnvValue(name, value);
    if (name in metroEnv && metroEnv[name] !== value) {
      throw new Error(`--env sets ${name} twice with different values`);
    }
    metroEnv[name] = value;
  }
  return metroEnv;
}

export function validateMetroEnv(candidate: unknown): MetroEnv {
  if (candidate === undefined) return {};
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    throw new Error("env must be an object of string values");
  }
  const metroEnv: MetroEnv = {};
  for (const [name, value] of Object.entries(candidate)) {
    assertLaneEnvName(name);
    if (typeof value !== "string") throw new Error(`env ${name} must be a string`);
    assertLaneEnvValue(name, value);
    metroEnv[name] = value;
  }
  return metroEnv;
}

export function sameMetroEnv(left: MetroEnv = {}, right: MetroEnv = {}): boolean {
  return metroEnvFingerprint(left) === metroEnvFingerprint(right);
}

export function metroEnvFingerprint(metroEnv: MetroEnv = {}): string {
  const sorted = Object.keys(metroEnv)
    .sort()
    .map((name) => [name, metroEnv[name]]);
  return crypto.createHash("sha256").update(JSON.stringify(sorted)).digest("hex").slice(0, 16);
}

/**
 * Metro keeps its transform cache under os.tmpdir() and leaves environment
 * variables out of the cache key, so inlined variables leak between bundles
 * that share it. Each distinct lane environment gets its own temp directory.
 */
export function metroTempDirectory(metroEnv: MetroEnv = {}, base = os.tmpdir()): string {
  return path.join(base, "simfleet-metro", metroEnvFingerprint(metroEnv));
}

export function describeMetroEnv(metroEnv: MetroEnv = {}): string {
  const assignments = Object.entries(metroEnv).map(([name, value]) => `${name}=${value}`);
  return assignments.length ? assignments.join(" ") : "(none)";
}

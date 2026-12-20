import path from "node:path";
import { parseMetroEnvAssignments, type MetroEnv } from "./metro-env";

export class UsageError extends Error {}

export type LaneUpArgs = {
  platform: "ios" | "android";
  environment: string;
  deviceId?: string;
  stock: boolean;
  tablet: boolean;
  shellExport: boolean;
  waitSeconds?: number;
  metroEnv: MetroEnv;
};

const LANE_UP_VALUE_FLAGS = ["--wait", "--device", "--env"];

function flagValue(argumentList: string[], name: string): string | undefined {
  const index = argumentList.indexOf(name);
  if (index === -1) return undefined;
  const value = argumentList[index + 1];
  if (value === undefined || value.startsWith("--")) throw new UsageError(`${name} needs a value`);
  return value;
}

function flagValues(argumentList: string[], name: string): string[] {
  return argumentList.flatMap((argument, index) => {
    if (argument !== name) return [];
    const value = argumentList[index + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${name} needs a value`);
    return [value];
  });
}

function laneMetroEnv(argumentList: string[]): MetroEnv {
  const assignments = flagValues(argumentList, "--env");
  try {
    return parseMetroEnvAssignments(assignments);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

export function laneUpPrintsShellCode(rest: string[]): boolean {
  return rest.includes("--export");
}

export function parseLaneUpArgs(rest: string[]): LaneUpArgs {
  const deviceFlag = flagValue(rest, "--device");
  const wait = flagValue(rest, "--wait");
  const metroEnv = laneMetroEnv(rest);
  const waitSeconds = wait === undefined ? undefined : Number(wait);
  if (waitSeconds !== undefined && !Number.isFinite(waitSeconds)) {
    throw new UsageError(`--wait takes seconds, got ${wait}`);
  }
  const positional = rest.filter(
    (argument, index) =>
      !argument.startsWith("--") && !LANE_UP_VALUE_FLAGS.includes(rest[index - 1] ?? ""),
  );
  const [platform = "ios", environment, positionalDevice] = positional;
  if (platform !== "ios" && platform !== "android") {
    throw new UsageError(`lane up takes ios or android, got ${platform}`);
  }
  if (deviceFlag && positionalDevice && deviceFlag !== positionalDevice) {
    throw new UsageError(`--device ${deviceFlag} and the device argument ${positionalDevice} differ`);
  }
  const deviceId = deviceFlag || positionalDevice || undefined;
  return {
    platform,
    environment: environment || "development",
    ...(deviceId ? { deviceId } : {}),
    stock: rest.includes("--stock"),
    tablet: rest.includes("--tablet"),
    shellExport: laneUpPrintsShellCode(rest),
    ...(waitSeconds === undefined ? {} : { waitSeconds }),
    metroEnv,
  };
}

export function parseLaneSwitchArgs(
  rest: string[],
  cwd: string,
): { laneId: string; worktreePath: string } {
  const [laneId, worktreePath, ...extra] = rest;
  if (!laneId || !worktreePath || extra.length) {
    throw new UsageError("lane switch takes <laneId> <worktreePath>");
  }
  return { laneId, worktreePath: path.resolve(cwd, worktreePath) };
}

export type LaneEnvArgs = { worktreePath?: string; platform?: "ios" | "android" };

export function parseLaneEnvArgs(rest: string[], cwd: string): LaneEnvArgs {
  const worktree = flagValue(rest, "--worktree");
  const platform = flagValue(rest, "--platform");
  const unknown = rest.filter(
    (argument, index) =>
      !["--worktree", "--platform"].includes(argument) &&
      !["--worktree", "--platform"].includes(rest[index - 1] ?? ""),
  );
  if (unknown.length) throw new UsageError(`lane env does not take ${unknown.join(" ")}`);
  if (platform !== undefined && platform !== "ios" && platform !== "android") {
    throw new UsageError(`--platform takes ios or android, got ${platform}`);
  }
  return {
    ...(worktree ? { worktreePath: path.resolve(cwd, worktree) } : {}),
    ...(platform ? { platform } : {}),
  };
}

export type NativeEnsureArgs = {
  worktreePath: string;
  deviceId: string;
  mode: "debug" | "release";
  force: boolean;
};

export function parseNativeEnsureArgs(rest: string[]): NativeEnsureArgs {
  const flags = rest.filter((argument) => argument.startsWith("--"));
  const unknown = flags.filter((flag) => flag !== "--force");
  if (unknown.length) throw new UsageError(`native ensure does not take ${unknown.join(" ")}`);
  const positional = rest.filter((argument) => !argument.startsWith("--"));
  const [worktreePath, deviceId, mode] = positional;
  if (!worktreePath || !deviceId || !mode || positional.length > 3) {
    throw new UsageError("native ensure takes <worktreePath> <udid|serial> <debug|release> [--force]");
  }
  if (mode !== "debug" && mode !== "release") {
    throw new UsageError(`native ensure takes debug or release, got ${mode}`);
  }
  return { worktreePath, deviceId, mode, force: flags.includes("--force") };
}

const HELP_WORDS = ["help", "--help", "-h"];
const TEXT_INPUT_COMMANDS = ["type"];

export function isHelpRequest(argumentList: string[]): boolean {
  const [domain, command] = argumentList;
  if (HELP_WORDS.includes(domain ?? "")) return true;
  if (TEXT_INPUT_COMMANDS.includes(command ?? "")) return false;
  return argumentList.some((argument) => argument === "--help" || argument === "-h");
}

export function usageFor(usageText: string, domain: string | undefined): string {
  const [heading, ...lines] = usageText.split("\n");
  const entries: string[][] = [];
  for (const line of lines) {
    if (line.startsWith("  simfleet ") || !entries.length) entries.push([line]);
    else entries[entries.length - 1].push(line);
  }
  const domainEntries = entries.filter((entry) => entry[0].startsWith(`  simfleet ${domain} `));
  if (!domain || HELP_WORDS.includes(domain) || !domainEntries.length) return usageText;
  return [heading, ...domainEntries.flat()].join("\n");
}

export type LaneTargetCommand = "launch" | "wait" | "stop" | "log" | "open-url" | "down";

export type LaneTargetArgs = {
  laneId?: string;
  platform?: "ios" | "android";
  wait: boolean;
  timeoutSeconds?: number;
  url?: string;
};

const LANE_TARGET_FLAGS: Record<LaneTargetCommand, { values: string[]; switches: string[] }> = {
  launch: { values: ["--timeout", "--platform"], switches: ["--wait"] },
  wait: { values: ["--timeout", "--platform"], switches: [] },
  stop: { values: ["--platform"], switches: [] },
  log: { values: ["--platform"], switches: [] },
  "open-url": { values: ["--platform"], switches: [] },
  down: { values: [], switches: [] },
};

export function parseLaneTargetArgs(command: LaneTargetCommand, rest: string[]): LaneTargetArgs {
  const { values, switches } = LANE_TARGET_FLAGS[command];
  const positional: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (values.includes(argument)) {
      index += 1;
      continue;
    }
    if (switches.includes(argument)) continue;
    if (argument.startsWith("-")) throw new UsageError(`lane ${command} does not take ${argument}`);
    positional.push(argument);
  }
  const timeout = flagValue(rest, "--timeout");
  const timeoutSeconds = timeout === undefined ? undefined : Number(timeout);
  if (timeoutSeconds !== undefined && !Number.isFinite(timeoutSeconds)) {
    throw new UsageError(`--timeout takes seconds, got ${timeout}`);
  }
  const platform = flagValue(rest, "--platform");
  if (platform !== undefined && platform !== "ios" && platform !== "android") {
    throw new UsageError(`--platform takes ios or android, got ${platform}`);
  }
  const takesUrl = command === "open-url";
  const [laneId, ...urlParts] = takesUrl && positional.length === 1 ? [undefined, ...positional] : positional;
  if (laneId === "") throw new UsageError(`lane ${command} got an empty lane id`);
  if (!takesUrl && urlParts.length) {
    throw new UsageError(`lane ${command} takes one lane id, got ${positional.join(" ")}`);
  }
  const url = urlParts.join(" ");
  if (takesUrl && !url) throw new UsageError("lane open-url needs a url or path");
  return {
    ...(laneId === undefined ? {} : { laneId }),
    ...(platform ? { platform } : {}),
    wait: rest.includes("--wait"),
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    ...(takesUrl ? { url } : {}),
  };
}

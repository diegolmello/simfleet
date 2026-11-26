import path from "node:path";

export class UsageError extends Error {}

export type LaneUpArgs = {
  platform: "ios" | "android";
  environment: string;
  deviceId?: string;
  stock: boolean;
  tablet: boolean;
  waitSeconds?: number;
};

const LANE_UP_VALUE_FLAGS = ["--wait", "--device"];

function flagValue(argumentList: string[], name: string): string | undefined {
  const index = argumentList.indexOf(name);
  if (index === -1) return undefined;
  const value = argumentList[index + 1];
  if (value === undefined || value.startsWith("--")) throw new UsageError(`${name} needs a value`);
  return value;
}

export function parseLaneUpArgs(rest: string[]): LaneUpArgs {
  const deviceFlag = flagValue(rest, "--device");
  const wait = flagValue(rest, "--wait");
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
    ...(waitSeconds === undefined ? {} : { waitSeconds }),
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

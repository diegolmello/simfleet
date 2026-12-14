export type LaneDeviceArgs = {
  platform: "ios" | "android";
  operation: string[];
};

function validPress(args: string[]): boolean {
  const target = args.at(-1) === "--settle" ? args.slice(0, -1) : args;
  if (target.length === 1) return /^@e[0-9]+$/.test(target[0]);
  return target.length === 2 && target.every((value) => /^[0-9]{1,5}$/.test(value));
}

export function parseLaneDevice(args: string[]): LaneDeviceArgs {
  const [platform, ...operation] = args;
  if (platform !== "ios" && platform !== "android") {
    throw new Error("lane device takes ios or android");
  }
  const [command, argument] = operation;
  if (
    (command === "back" && operation.length === 1) ||
    (command === "press" && validPress(operation.slice(1))) ||
    (operation.length === 2 &&
      ((command === "snapshot" && argument === "-i") ||
        (command === "scroll" && argument === "down") ||
        (command === "wait" && argument === "stable") ||
        (command === "screenshot" && /^\.scratch\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.png$/.test(argument))))
  ) {
    return { platform, operation };
  }
  throw new Error("Unsupported lane device arguments. See simfleet lane --help");
}

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentIdentity } from "./identity";
import { parseLaneDevice, type LaneDeviceArgs } from "./lane-device-args";
import { ownedLaneDevice } from "./lane-device-connection";

const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

export function saveScreenshot(source: string, destination: string): void {
  if (process.platform !== "darwin") throw new Error("Lane screenshots require macOS");
  const image = fs.readFileSync(source);
  const { O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
  const file = fs.openSync(destination, O_WRONLY | O_CREAT | O_EXCL | DARWIN_O_NOFOLLOW_ANY, 0o600);
  try {
    fs.writeFileSync(file, image);
  } finally {
    fs.closeSync(file);
  }
}

export function deviceCommand(
  { platform, operation }: LaneDeviceArgs,
  { stateDirectory, target }: Awaited<ReturnType<typeof ownedLaneDevice>>,
) {
  const home = os.userInfo().homedir;
  const sdk = path.join(home, "Library/Android/sdk");
  const capture = operation[0] === "screenshot" ? path.join(stateDirectory, `${crypto.randomUUID()}.png`) : null;
  return {
    capture,
    executable: "/opt/homebrew/bin/node",
    args: [
      "/opt/homebrew/bin/agent-device",
      "--config", path.join(import.meta.dir, "lane-device-config.json"),
      "--platform", platform,
      platform === "ios" ? "--udid" : "--serial", target,
      ...(capture ? ["screenshot", capture] : operation),
    ],
    env: {
      HOME: home,
      PATH: `/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:${sdk}/platform-tools`,
      ANDROID_HOME: sdk,
      AGENT_DEVICE_STATE_DIR: stateDirectory,
    },
  };
}

export async function runLaneDevice(args: string[], caller: AgentIdentity | null): Promise<number> {
  const request = parseLaneDevice(args);
  const connection = await ownedLaneDevice(request.platform, caller);
  const command = deviceCommand(request, connection);
  const { capture } = command;
  const child = spawnSync(command.executable, command.args, {
    env: command.env,
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
    encoding: "utf8",
  });
  if (child.error) throw child.error;
  if (capture) {
    const destination = request.operation[1];
    if (child.status === 0) {
      if (!fs.existsSync(".scratch")) fs.mkdirSync(".scratch", { mode: 0o700 });
      try {
        saveScreenshot(capture, destination);
      } finally {
        fs.unlinkSync(capture);
      }
    }
    process.stdout.write(child.stdout.replaceAll(capture, destination));
  }
  return child.status ?? (child.signal ? 128 + os.constants.signals[child.signal] : 1);
}

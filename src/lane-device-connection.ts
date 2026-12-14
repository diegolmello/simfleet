import { realpath, stat } from "node:fs/promises";
import { get } from "node:http";
import os from "node:os";
import path from "node:path";
import { sameAgent, type AgentIdentity } from "./identity";
import type { LaneConnection, ListedLane } from "./lane-env";
import type { DevicePlatform } from "./state";

type DeviceConnection = { laneId: string; target: string; stateDirectory: string };

type DeviceBinding = LaneConnection & {
  platform: DevicePlatform;
  agentDeviceStateDir: string;
};

function readLocalLaneApi(endpoint: string, caller: AgentIdentity): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = get(
      {
        hostname: "127.0.0.1",
        port: 8790,
        path: endpoint,
        agent: false,
        signal: AbortSignal.timeout(15_000),
        headers: { "x-simfleet-agent": caller.agent, "x-simfleet-session": caller.sessionId },
      },
      (response) => {
        response.on("error", reject);
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`Simfleet lane API returned HTTP ${response.statusCode}`));
          return;
        }
        response.setEncoding("utf8");
        let body = "";
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on("error", reject);
  });
}

async function canonicalStateDirectory(
  stateDirectory: string,
  laneId: string,
  applicationSupport: string,
): Promise<string> {
  const laneRoot = path.dirname(stateDirectory);
  const fleetRoot = path.dirname(laneRoot);
  if (
    !path.isAbsolute(stateDirectory) || path.resolve(stateDirectory) !== stateDirectory ||
    path.basename(stateDirectory) !== laneId || path.basename(laneRoot) !== "agent-device" ||
    path.dirname(fleetRoot) !== applicationSupport
  ) {
    throw new Error("Invalid lane agent-device state directory");
  }
  const canonical = await realpath(stateDirectory);
  if (canonical !== stateDirectory || !(await stat(canonical)).isDirectory()) {
    throw new Error("Invalid lane agent-device state directory");
  }
  return canonical;
}

export async function resolveOwnedLaneDevice(
  platform: DevicePlatform,
  cwd: string,
  caller: AgentIdentity,
  applicationSupport: string,
  read: (endpoint: string, caller: AgentIdentity) => Promise<unknown>,
): Promise<DeviceConnection> {
  const listing = (await read("/api/v1/lanes", caller)) as { lanes?: ListedLane[] } | null;
  if (!Array.isArray(listing?.lanes)) throw new Error("Invalid simfleet lane listing");
  const matches = listing.lanes.filter((lane) =>
    lane?.worktreePath === cwd &&
    (lane.platform ?? "ios") === platform &&
    (lane.mode === "release" || (lane.mode === "debug" && lane.processRunning === true)) &&
    lane.owner && sameAgent(lane.owner, caller),
  );
  if (matches.length !== 1) {
    throw new Error(`Expected one active ${platform} lane owned by this agent in ${cwd}; found ${matches.length}`);
  }
  const [lane] = matches;
  if (typeof lane.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(lane.id)) {
    throw new Error("Invalid simfleet lane id");
  }
  if (listing.lanes.some((other) => other !== lane && other?.id === lane.id)) {
    throw new Error("Ambiguous simfleet lane id");
  }
  const binding = (await read(`/api/v1/lanes/${lane.id}/env`, caller)) as DeviceBinding | null;
  const pins = binding?.agentDeviceEnv;
  if (
    binding?.laneId !== lane.id || binding.platform !== platform ||
    typeof binding.deviceId !== "string" || binding.deviceId !== lane.simulatorUdid ||
    typeof binding.agentDeviceStateDir !== "string" ||
    pins?.AGENT_DEVICE_PLATFORM !== platform || pins.AGENT_DEVICE_STATE_DIR !== binding.agentDeviceStateDir
  ) {
    throw new Error("Simfleet lane connection does not match the owned lane");
  }
  const target = platform === "ios" ? binding.deviceId : binding.serial;
  const validTarget = platform === "ios"
    ? /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
    : /^emulator-[0-9]+$/;
  const pinnedTarget = platform === "ios" ? pins.AGENT_DEVICE_UDID : pins.AGENT_DEVICE_SERIAL;
  const otherTarget = platform === "ios" ? pins.AGENT_DEVICE_SERIAL : pins.AGENT_DEVICE_UDID;
  if (typeof target !== "string" || !validTarget.test(target) || pinnedTarget !== target || otherTarget !== undefined) {
    throw new Error(`Simfleet lane has no valid ${platform} device target`);
  }
  const stateDirectory = await canonicalStateDirectory(binding.agentDeviceStateDir, lane.id, applicationSupport);
  return { laneId: lane.id, target, stateDirectory };
}

export async function ownedLaneDevice(
  platform: DevicePlatform,
  caller: AgentIdentity | null,
): Promise<DeviceConnection> {
  if (!caller) throw new Error("Lane device commands require the caller's agent session identity");
  if (!/^[\w.-]{1,40}$/.test(caller.agent) || !/^[\x21-\x7e]{1,200}$/.test(caller.sessionId)) {
    throw new Error("Invalid agent session identity");
  }
  const cwd = await realpath(process.cwd());
  const home = await realpath(os.userInfo().homedir);
  const applicationSupport = path.join(home, "Library", "Application Support");
  return resolveOwnedLaneDevice(platform, cwd, caller, applicationSupport, readLocalLaneApi);
}

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  UsageError,
  isHelpRequest,
  laneUpPrintsShellCode,
  parseLaneEnvArgs,
  parseLaneSwitchArgs,
  parseLaneTargetArgs,
  parseLaneUpArgs,
  parseNativeEnsureArgs,
  usageFor,
  type LaneTargetArgs,
} from "./cli-args";
import { controls, withSubagent, type AgentIdentity } from "./identity";
import { acquireWhenFree, type LaneAcquireAttempt } from "./lane-wait";
import { describeMetroEnv } from "./metro-env";
import { fetchWithReconnect } from "./server-fetch";
import {
  laneShellVariables,
  shellExportLine,
  worktreeLane,
  type LaneConnection,
  type ListedLane,
} from "./lane-env";

const baseUrl = process.env.SIM_FLEET_URL || "http://127.0.0.1:8790";
const args = process.argv.slice(2);

/**
 * Identifies the coding-agent session running this CLI so the fleet can show
 * which Claude Code or Codex session is driving each device.
 */
function sessionIdentity(): AgentIdentity | null {
  const agent = process.env.SIMFLEET_AGENT;
  const sessionId = process.env.SIMFLEET_SESSION_ID;
  if (agent && sessionId) return { agent, sessionId };
  if (process.env.CLAUDE_CODE_SESSION_ID) {
    return { agent: "claude", sessionId: process.env.CLAUDE_CODE_SESSION_ID };
  }
  const codexThread = process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID;
  if (codexThread) return { agent: "codex", sessionId: codexThread };
  return null;
}

function callerIdentity(): AgentIdentity | null {
  const session = sessionIdentity();
  return session && withSubagent(session, process.env.SIMFLEET_SUBAGENT);
}

function laneExportLine(connection: LaneConnection): string {
  const subagent = process.env.SIMFLEET_SUBAGENT;
  return shellExportLine({
    ...laneShellVariables(connection),
    ...(subagent ? { SIMFLEET_SUBAGENT: subagent } : {}),
  });
}

function reportMetroEnv(connection: LaneConnection): void {
  console.error(`Metro env: ${describeMetroEnv(connection.metroEnv)}`);
}

function identityHeaders(): Record<string, string> {
  const identity = callerIdentity();
  return identity
    ? { "x-simfleet-agent": identity.agent, "x-simfleet-session": identity.sessionId }
    : {};
}

function currentWorktree(): string | undefined {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function worktreeRoot(): string {
  const worktree = currentWorktree();
  if (!worktree) throw new Error("Run simfleet lane from inside a git worktree");
  return worktree;
}

function projectEndpoint(endpoint: string): string {
  const worktree = currentWorktree();
  return worktree ? endpoint + "?" + new URLSearchParams({ worktreePath: worktree }) : endpoint;
}

function usage(): never {
  const help = isHelpRequest(args);
  const usageText = `Usage:
  simfleet serve [--no-tray]          start the dashboard + API (127.0.0.1:8790)
  simfleet tray                       run the macOS menu-bar icon
  simfleet init                       write a starter .sim-fleet/project.json
  simfleet skill install [--claude|--codex] [--project]
                                      install the agent skill for Claude Code / Codex
  simfleet version
  simfleet status | ports | agents
  simfleet claim <deviceId> [note]    attach this agent session to a device
  simfleet release <deviceId>
  simfleet emu list
  simfleet emu <boot|slim|restore|shutdown|tune> <avd> [--window] [--cold] [--stock]
  simfleet emu ui <avd> [x y]
  simfleet emu screenshot <avd> <out.png>
  simfleet emu tap|double-tap|long-press <avd> <x> <y>
  simfleet emu swipe <avd> <startX> <startY> <endX> <endY>
  simfleet emu type <avd> <text>
  simfleet emu key <avd> <code>
  simfleet emu button <avd> <home|back|app-switcher|menu|lock|power|volume-up|volume-down>
  simfleet emu rotate <avd> <orientation>
  simfleet emu open-url <avd> <url>
  simfleet emu dev-menu <avd>
  simfleet worktree create <name> <branch> [startPoint]
  simfleet native plan <worktreePath> <debug|release> [udid|serial]
  simfleet native ensure <worktreePath> <udid|serial> <debug|release> [--force]
                                      reuse the cached build for the native fingerprint or build it, then
                                      install; --force rebuilds and replaces the cached build
  simfleet sim list
  simfleet sim <boot|slim|restore|shutdown|open> <udid>   (boot is slim; --stock opts out)
  simfleet sim ui <udid> [x y]
  simfleet sim tap <udid> <x> <y> [width height]
  simfleet sim swipe <udid> <startX> <startY> <endX> <endY> [width height]
  simfleet sim type <udid> <text>
  simfleet sim key <udid> <code> [modifier,...]
  simfleet sim button <udid> <button>
  simfleet sim rotate <udid> <orientation>
  simfleet sim open-url <udid> <url>
  simfleet sim shake <udid>
  simfleet lane up [ios|android] [environment] [--device <id>] [--stock] [--tablet] [--env KEY=VALUE]...
                   [--wait <seconds>] [--export]
                                      lease a free pool device and a Metro port when needed;
                                      a subagent sets SIMFLEET_SUBAGENT=<name> to get a lane of its own;
                                      checks the device and repairs what the last session left (lock screen,
                                      RTL, font scale, locale, network, app data); skips a device it cannot
                                      repair or that times out booting, marks it unhealthy (simfleet status
                                      shows why) and reports it; a later passing check or a successful
                                      emu boot clears the mark; --device picks one pool device (udid or AVD);
                                      --stock uses an unslimmed device (push, photos, TalkBack, ...);
                                      --tablet uses the (stock) tablet pool; --env adds a variable to this
                                      lane's Metro only (repeatable; kept by lane switch; a lane with other
                                      --env values gets its own Metro transform cache); when the pool is full it waits
                                      for a device to free (default ${DEFAULT_LANE_WAIT_SECONDS}s); --export prints
                                      one shell export line instead of JSON, for eval "$(...)";
                                      on failure it prints false, so the eval fails too
  simfleet lane env [--worktree <path>] [--platform ios|android]
                                      print the export line of the lane already up for this worktree
  simfleet lane device ios|android <operation>
                                      snapshot -i | press @eN [--settle] | press x y [--settle] |
                                      scroll down | wait stable | back | screenshot .scratch/name.png
                                      use this session's running lane from the worktree root
  simfleet lane switch <laneId> <worktreePath>
                                      keep the lane's device, claim and port; serve another worktree's Metro
                                      on it (then native ensure + lane launch, as printed)
  simfleet lane down [laneId]         stop one lane or this session's lanes in the current project
                                      including its subagents' lanes; a subagent stops only its own
  simfleet lane list
  simfleet lane launch [laneId] [--wait] [--timeout <seconds>] [--platform ios|android]
                                      (re)start the app; --wait also waits for the bundle on Metro lanes
  simfleet lane wait [laneId] [--timeout <seconds>] [--platform ios|android]
                                      Metro lanes only. Wait for the JS bundle from the latest launch
                                      (default timeout ${DEFAULT_BUNDLE_TIMEOUT_SECONDS}s)
  simfleet lane stop [laneId] [--platform ios|android]
  simfleet lane log [laneId] [--platform ios|android]
                                      Metro lanes only. Show the Metro log
  simfleet lane open-url [laneId] <url-or-path> [--platform ios|android]
                                      launch, wait, stop, log and open-url act on this worktree's lane
                                      when no laneId is given; --platform picks one when it holds two`;
  (help ? console.log : console.error)(usageFor(usageText, args[0]));
  process.exit(help ? 0 : 2);
}

const SERVER_START_TIMEOUT_MS = 90_000;
const LAUNCH_AGENT_LABEL = "dev.simfleet.serve";
const DEFAULT_BUNDLE_TIMEOUT_SECONDS = 600;

function kickstartLaunchAgent(): boolean {
  if (process.platform !== "darwin") return false;
  const job = `gui/${os.userInfo().uid}/${LAUNCH_AGENT_LABEL}`;
  return spawnSync("launchctl", ["kickstart", job], { stdio: "ignore" }).status === 0;
}

function spawnDetachedServer(logDirectory: string): () => boolean {
  const log = fs.openSync(path.join(logDirectory, "serve.log"), "a");
  const entry = path.resolve(import.meta.dir, "..", "bin", "simfleet.ts");
  const child = spawn(process.execPath, [entry, "serve"], {
    detached: true,
    stdio: ["ignore", log, log],
  });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  child.unref();
  fs.closeSync(log);
  return () => exited;
}

/** Starts `simfleet serve` in the background when nothing answers, so agents never have to. */
async function startServer(): Promise<void> {
  const logDirectory = path.join(os.homedir(), "Library", "Logs", "simfleet");
  fs.mkdirSync(logDirectory, { recursive: true });
  const serverExited = kickstartLaunchAgent() ? () => false : spawnDetachedServer(logDirectory);
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline && !serverExited()) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      await fetch(new URL("/api/v1/capabilities", baseUrl), { signal: AbortSignal.timeout(1000) });
      return;
    } catch {
      // Still starting.
    }
  }
  throw new Error(`simfleet serve did not start; see ${path.join(logDirectory, "serve.log")}`);
}

function fetchServer(url: URL, init?: RequestInit): Promise<Response> {
  return fetchWithReconnect(url, init, {
    fetch,
    startServer: process.env.SIM_FLEET_URL ? null : startServer,
  });
}

async function request(pathname: string, init?: RequestInit): Promise<unknown> {
  const response = await fetchServer(new URL(pathname, baseUrl), {
    ...init,
    headers: {
      ...identityHeaders(),
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers as Record<string, string> | undefined),
    },
  });
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json")
    ? await response.json()
    : await response.text();
  if (!response.ok) {
    const message =
      typeof payload === "object" && payload && "error" in payload
        ? String((payload as { error: unknown }).error)
        : String(payload);
    throw new Error(`${response.status} ${message}`);
  }
  return payload;
}

function number(value: string | undefined, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) usage();
  return parsed;
}

async function post(pathname: string, payload?: unknown): Promise<unknown> {
  return request(pathname, {
    method: "POST",
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

type Job = { status?: string; error?: string; result?: unknown; poolHolders?: string[] };

async function finishedJob(started: unknown, intervalMs: number): Promise<Job | null> {
  const accepted = started as { job?: Job; pollUrl?: string };
  if (!accepted.job || !accepted.pollUrl) return null;
  let job = accepted.job;
  while (job.status === "running") {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    job = ((await request(accepted.pollUrl)) as { job: Job }).job;
  }
  return job;
}

async function waitForJob(
  started: unknown,
  fallbackError: string,
  intervalMs = 1000,
): Promise<unknown> {
  const job = await finishedJob(started, intervalMs);
  if (!job) return started;
  if (job.status === "failed") throw new Error(job.error || fallbackError);
  return job.result ?? job;
}

const DEFAULT_LANE_WAIT_SECONDS = 1800;
const LANE_RETRY_INTERVAL_MS = 10_000;

async function laneUp(rest: string[]): Promise<unknown> {
  const {
    platform,
    environment,
    deviceId,
    stock,
    tablet,
    shellExport,
    waitSeconds: requestedWait,
    metroEnv,
  } = parseLaneUpArgs(rest);
  const kind = tablet ? "tablet" : stock ? "stock" : "slim";
  const waitSeconds = requestedWait ?? DEFAULT_LANE_WAIT_SECONDS;
  if (!callerIdentity()) {
    throw new Error("Could not detect the calling agent session; set SIMFLEET_AGENT and SIMFLEET_SESSION_ID");
  }
  const worktreePath = worktreeRoot();
  const attempt = async (): Promise<LaneAcquireAttempt> => {
    const job = await finishedJob(
      await post("/api/v1/lanes/acquire", {
        worktreePath,
        platform,
        environment,
        deviceId,
        stock,
        tablet,
        env: metroEnv,
      }),
      1000,
    );
    if (!job) throw new Error("Lane acquire did not start a job");
    if (job.status === "failed" && job.poolHolders) return { poolHolders: job.poolHolders };
    if (job.status === "failed") throw new Error(job.error || "Lane acquire failed");
    return { acquired: job.result };
  };
  const acquired = (await acquireWhenFree({
    attempt,
    timeoutSeconds: waitSeconds,
    retryIntervalMs: LANE_RETRY_INTERVAL_MS,
    onWaitStart: (poolHolders) =>
      console.error(
        `Every ${kind} ${platform} lane device is taken (${poolHolders.join("; ")}); waiting up to ${waitSeconds}s for one to free`,
      ),
  })) as LaneConnection & { skippedUnhealthy?: string[] };
  for (const skipped of acquired.skippedUnhealthy || []) console.error(`Skipped ${skipped}`);
  reportMetroEnv(acquired);
  const exportLine = laneExportLine(acquired);
  if (shellExport) return exportLine;
  console.error(exportLine);
  return acquired;
}

/**
 * Callers run shell code with eval "$(...)", so a failure prints `false` on stdout: the eval then
 * fails too instead of evaluating nothing, and an interactive shell stays open.
 */
async function asShellCode(print: () => Promise<unknown>): Promise<unknown> {
  try {
    return await print();
  } catch (error) {
    console.log("false");
    throw error;
  }
}

async function laneEnv(rest: string[]): Promise<string> {
  const { worktreePath = worktreeRoot(), platform } = parseLaneEnvArgs(rest, process.cwd());
  const { lanes } = (await request("/api/v1/lanes")) as { lanes: ListedLane[] };
  const lane = worktreeLane(lanes, worktreePath, platform, callerIdentity());
  const connection = (await request(`/api/v1/lanes/${encodeURIComponent(lane.id)}/env`)) as LaneConnection;
  reportMetroEnv(connection);
  return laneExportLine(connection);
}

async function waitForBundle(laneId: string, timeoutSeconds: number): Promise<unknown> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    const status = (await request(`/api/v1/lanes/${encodeURIComponent(laneId)}/bundle`)) as {
      state: "loading" | "loaded" | "failed";
      error?: string;
    };
    if (status.state === "loaded") return status;
    if (status.state === "failed") {
      throw new Error(`Lane ${laneId} failed to load its JS bundle: ${status.error}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Lane ${laneId} did not finish loading its JS bundle within ${timeoutSeconds}s; see simfleet lane log ${laneId}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function getScreenSize(udid: string): Promise<{ width: number; height: number }> {
  const definition = (await request(`/api/v1/simulators/${udid}/definition`)) as {
    screen?: { rect?: { width?: number; height?: number } };
  };
  const width = definition.screen?.rect?.width;
  const height = definition.screen?.rect?.height;
  if (typeof width !== "number" || typeof height !== "number") {
    throw new Error(`Simulator ${udid} did not report usable screen dimensions`);
  }
  return { width, height };
}

async function laneIdFor(target: LaneTargetArgs): Promise<string> {
  if (target.laneId !== undefined) return target.laneId;
  const { lanes } = (await request("/api/v1/lanes")) as { lanes: ListedLane[] };
  return worktreeLane(lanes, worktreeRoot(), target.platform, callerIdentity()).id;
}

async function main(): Promise<unknown> {
  if (isHelpRequest(args)) usage();
  const [domain, command, ...rest] = args;
  if (domain === "status") return request(projectEndpoint("/api/v1/status"));
  if (domain === "ports") return request(projectEndpoint("/api/v1/ports"));
  if (domain === "agents") return request("/api/v1/agents");
  if (domain === "claim" || domain === "release") {
    if (!command) usage();
    const identity = callerIdentity();
    if (!identity) {
      throw new Error(
        "Could not detect the calling agent session; set SIMFLEET_AGENT and SIMFLEET_SESSION_ID",
      );
    }
    return request(`/api/v1/devices/${encodeURIComponent(command)}/claim`, {
      method: domain === "claim" ? "POST" : "DELETE",
      body: JSON.stringify({ ...identity, note: rest.join(" ") || undefined }),
    });
  }

  if (domain === "emu") {
    if (command === "list") {
      const status = (await request("/api/v1/status")) as { emulators: unknown; android: unknown };
      return { android: status.android, emulators: status.emulators };
    }
    const [avd, ...emuArgs] = rest;
    if (!command || !avd) usage();
    const base = `/api/v1/emulators/${encodeURIComponent(avd)}`;
    if (["boot", "slim", "restore", "shutdown", "tune"].includes(command)) {
      return waitForJob(
        await post(`${base}/${command}`, {
          headless: !emuArgs.includes("--window"),
          cold: emuArgs.includes("--cold"),
          stock: emuArgs.includes("--stock"),
        }),
        `Emulator ${command} failed`,
        2000,
      );
    }
    if (command === "ui") {
      const query = emuArgs.length >= 2 ? `?x=${number(emuArgs[0])}&y=${number(emuArgs[1])}` : "";
      return request(`${base}/ui${query}`);
    }
    if (command === "screenshot") {
      if (!emuArgs[0]) usage();
      const response = await fetchServer(new URL(`${base}/screenshot`, baseUrl), {
        headers: identityHeaders(),
      });
      if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
      await Bun.write(emuArgs[0], await response.arrayBuffer());
      return { saved: emuArgs[0] };
    }
    let input: Record<string, unknown>;
    switch (command) {
      case "tap":
      case "double-tap":
      case "long-press":
        input = { kind: command, x: number(emuArgs[0]), y: number(emuArgs[1]) };
        break;
      case "swipe":
        input = {
          kind: "swipe",
          startX: number(emuArgs[0]),
          startY: number(emuArgs[1]),
          endX: number(emuArgs[2]),
          endY: number(emuArgs[3]),
        };
        break;
      case "type":
        if (!emuArgs.length) usage();
        input = { kind: "text", text: emuArgs.join(" ") };
        break;
      case "key":
        if (!emuArgs[0]) usage();
        input = { kind: "key", code: emuArgs[0] };
        break;
      case "button":
        if (!emuArgs[0]) usage();
        input = { kind: "button", button: emuArgs[0] };
        break;
      case "rotate":
        if (!emuArgs[0]) usage();
        input = { kind: "orientation", orientation: emuArgs[0] };
        break;
      case "open-url":
        if (!emuArgs[0]) usage();
        input = { kind: "open-url", url: emuArgs[0] };
        break;
      case "dev-menu":
        input = { kind: "dev-menu" };
        break;
      default:
        usage();
    }
    return post(`${base}/input`, input);
  }

  if (domain === "worktree") {
    if (command === "create") {
      const [name, branch, startPoint] = rest;
      if (!name || !branch) usage();
      return post(projectEndpoint("/api/v1/worktrees"), { name, branch, startPoint });
    }
    usage();
  }

  if (domain === "native") {
    if (command === "plan") {
      const [worktreePath, mode, simulatorUdid] = rest;
      if (!worktreePath || !mode) usage();
      const query = new URLSearchParams({ worktreePath, mode });
      if (simulatorUdid) query.set("simulatorUdid", simulatorUdid);
      return request(`/api/v1/native-builds/plan?${query}`);
    }
    if (command === "ensure") {
      const { worktreePath, deviceId, mode, force } = parseNativeEnsureArgs(rest);
      const started = (await post("/api/v1/native-builds/ensure", {
        worktreePath,
        simulatorUdid: deviceId,
        mode,
        force,
      })) as { job?: { id?: string; status?: string; error?: string; result?: unknown } };
      const id = started.job?.id;
      if (!id) return started;
      for (;;) {
        const current = (await request(`/api/v1/native-builds/jobs/${encodeURIComponent(id)}`)) as {
          job: { status: string; error?: string; result?: unknown };
        };
        if (current.job.status === "complete") return current.job.result;
        if (current.job.status === "failed")
          throw new Error(current.job.error || "Native build failed");
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    usage();
  }

  if (domain === "lane") {
    if (command === "list") return request("/api/v1/lanes");
    if (command === "up") {
      return laneUpPrintsShellCode(rest) ? asShellCode(() => laneUp(rest)) : laneUp(rest);
    }
    if (command === "env") return asShellCode(() => laneEnv(rest));
    if (command === "switch") {
      const { laneId, worktreePath } = parseLaneSwitchArgs(rest, process.cwd());
      const switched = (await post(`/api/v1/lanes/${encodeURIComponent(laneId)}/switch`, {
        worktreePath,
      })) as { next?: string[] };
      for (const next of switched.next || []) console.error(next);
      return switched;
    }
    if (command === "down") {
      const identity = callerIdentity();
      const { laneId } = parseLaneTargetArgs("down", rest);
      const ids: string[] = [];
      if (laneId) {
        ids.push(laneId);
      } else {
        const query = new URLSearchParams({ worktreePath: worktreeRoot() });
        const { lanes } = (await request(`/api/v1/lanes?${query}`)) as { lanes: ListedLane[] };
        for (const lane of lanes) {
          if (identity && lane.owner && controls(identity, lane.owner)) ids.push(lane.id);
        }
      }
      const stopped = [];
      for (const id of ids) stopped.push(await post(`/api/v1/lanes/${encodeURIComponent(id)}/stop`));
      return { stopped };
    }
    if (command === "launch" || command === "wait" || command === "stop") {
      const target = parseLaneTargetArgs(command, rest);
      const laneId = await laneIdFor(target);
      const timeoutSeconds = target.timeoutSeconds ?? DEFAULT_BUNDLE_TIMEOUT_SECONDS;
      if (command === "wait") return waitForBundle(laneId, timeoutSeconds);
      const started = await post(`/api/v1/lanes/${encodeURIComponent(laneId)}/${command}`);
      if (command === "stop") return started;
      const launched = (await waitForJob(started, "Lane launch failed")) as { delivery?: string };
      if (!target.wait || launched.delivery !== "metro") return launched;
      return { ...launched, bundle: await waitForBundle(laneId, timeoutSeconds) };
    }
    if (command === "open-url") {
      const target = parseLaneTargetArgs(command, rest);
      return post(`/api/v1/lanes/${encodeURIComponent(await laneIdFor(target))}/open-url`, {
        url: target.url,
      });
    }
    if (command === "log") {
      const target = parseLaneTargetArgs(command, rest);
      return request(`/api/v1/lanes/${encodeURIComponent(await laneIdFor(target))}/log`);
    }
    usage();
  }

  if (domain !== "sim" || !command) usage();
  if (command === "list") {
    const status = (await request("/api/v1/status")) as { simulators: unknown };
    return { simulators: status.simulators };
  }

  const [udid, ...inputArgs] = rest;
  if (!udid) usage();
  if (["boot", "slim", "restore", "shutdown", "open"].includes(command)) {
    return waitForJob(
      await post(
        `/api/v1/simulators/${udid}/${command}`,
        command === "boot" && inputArgs.includes("--stock") ? { stock: true } : undefined,
      ),
      `Simulator ${command} failed`,
    );
  }
  if (command === "ui") {
    const query =
      inputArgs.length >= 2 ? `?x=${number(inputArgs[0])}&y=${number(inputArgs[1])}` : "";
    return request(`/api/v1/simulators/${udid}/ui${query}`);
  }

  let input: Record<string, unknown>;
  switch (command) {
    case "tap":
    case "double-tap": {
      const size =
        inputArgs[2] === undefined || inputArgs[3] === undefined
          ? await getScreenSize(udid)
          : { width: number(inputArgs[2]), height: number(inputArgs[3]) };
      input = {
        kind: command,
        x: number(inputArgs[0]),
        y: number(inputArgs[1]),
        ...size,
      };
      break;
    }
    case "swipe": {
      const size =
        inputArgs[4] === undefined || inputArgs[5] === undefined
          ? await getScreenSize(udid)
          : { width: number(inputArgs[4]), height: number(inputArgs[5]) };
      input = {
        kind: "swipe",
        startX: number(inputArgs[0]),
        startY: number(inputArgs[1]),
        endX: number(inputArgs[2]),
        endY: number(inputArgs[3]),
        ...size,
      };
      break;
    }
    case "type":
      if (!inputArgs.length) usage();
      input = { kind: "text", text: inputArgs.join(" ") };
      break;
    case "key":
      if (!inputArgs[0]) usage();
      input = {
        kind: "key",
        code: inputArgs[0],
        modifiers: inputArgs[1]?.split(",").filter(Boolean),
      };
      break;
    case "button":
      if (!inputArgs[0]) usage();
      input = { kind: "button", button: inputArgs[0] };
      break;
    case "rotate":
      if (!inputArgs[0]) usage();
      input = { kind: "orientation", orientation: inputArgs[0] };
      break;
    case "open-url":
      if (!inputArgs[0]) usage();
      input = { kind: "open-url", url: inputArgs[0] };
      break;
    case "shake":
      input = { kind: "shake" };
      break;
    default:
      usage();
  }
  return post(`/api/v1/simulators/${udid}/input`, input);
}

export async function runCli(): Promise<void> {
  try {
    if (args[0] === "lane" && args[1] === "device") {
      const { runLaneDevice } = await import("./lane-device");
      process.exitCode = await runLaneDevice(args.slice(2), callerIdentity());
      return;
    }
    const result = await main();
    console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    if (error instanceof UsageError) usage();
    process.exit(1);
  }
}

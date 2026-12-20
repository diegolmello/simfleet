import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PROJECT,
  FLEET_CONFIG,
  legacyStateDirectory,
  PROJECTS,
  PROJECT_CONFIG,
  PROJECT_ROOT,
  LANE_POOL_KEYS,
  type LanesConfig,
  isAppEnvironment,
  isBuildMode,
  projectLanes,
  type AppEnvironment,
  type BuildMode,
} from "./config";
import {
  loadState,
  logPathFor,
  saveState,
  sessionPlatform,
  fleetBoots,
  clearBootTimeout,
  recordBootTimeout,
  recordDeviceHealth,
  setFleetBooted,
  setSlimOptOut,
  slimOptOuts,
  endedLane,
  unhealthyDevices,
  updateState,
  type DevicePlatform,
  type FleetSession,
} from "./state";
import {
  ANDROID_BUTTONS,
  adbShellFor,
  configureAndLaunchAndroid,
  describeEmulatorUi,
  EmulatorBootTimeoutError,
  emulatorAction,
  emulatorDefinition,
  emulatorScreenshot,
  getAndroidToolchain,
  getEmulators,
  isAvdName,
  listInstalledAvds,
  removeLaneReverse,
  sendEmulatorInput,
  serialForAvd,
  type AndroidButton,
  type AndroidInput,
  type EmulatorAction,
  type EmulatorActionOptions,
} from "./android";
import {
  androidStreamAvailable,
  attachAndroidViewer,
  closeAndroidStream,
  detachAndroidViewer,
  handleAndroidViewerMessage,
  type StreamViewer,
} from "./android-stream";
import {
  AGENT_HEADER,
  OPERATOR_HEADER,
  SESSION_HEADER,
  IDLE_LEASE_MS,
  agentHoldsLease,
  attributeAgents,
  deviceAttended,
  deviceHolders,
  getAgentSessions,
  recordAttachment,
  liveSession,
  releaseAttachment,
} from "./agents";
import { sameAgent, type AgentIdentity } from "./identity";
import {
  LanePoolFullError,
  agentDeviceEnvironment,
  agentDeviceStateDirectory,
  agentDeviceStateRoots,
  laneAgentDeviceStateDirectory,
  createAgentDeviceStateDirectory,
  devicesHeldByStockLanes,
  explicitLaneDevice,
  holdersOtherThan,
  laneKindFor,
  lanePoolCandidates,
  laneStopRefusal,
  occupiesSlot,
  pickLaneDevice,
  stockKeepReason,
  stockPoolMembers,
  type LaneDeviceCandidate,
  type LaneKind,
  type LaneSlot,
  type StockKeepers,
} from "./lanes";
import { OneInstallations } from "./one-installations";
import { acquireHealthyLane, createLaneAcquisitionQueue, UnhealthyLaneDeviceError } from "./lane-acquire";
import { bundleStatus, launchMarker } from "./bundle";
import { endedLaneMessage, withEndedLane, type LaneEndReason } from "./ended-lanes";
import { assertDiskFloor } from "./disk";
import {
  checkAndroidHealth,
  checkIosHealth,
  type DeviceHealthReport,
} from "./device-health";
import {
  createRebundledRelease,
  launchEmbeddedApp,
  ensureNativeShell,
  ensureOneApp,
  nativeBuildPlan,
  nativeIdentifierFor,
} from "./native";
import { createFleetWorktree } from "./worktree";
import { FleetProjects, additionalProjectRoots } from "./fleet-projects";
import { ProjectResolutionError, type Project } from "./project";
import { migrateLegacyStateDirectory } from "./state-migration";
import { describeMetroEnv, sameMetroEnv, validateMetroEnv, type MetroEnv } from "./metro-env";
import { type PlatformDevice, reapableDevices } from "./unattended";
import { stopStaleAppductDaemons } from "./appduct";
import {
  releaseEndedLaneAgentDeviceStates,
  releaseLaneAgentDeviceState,
} from "./agent-device-daemons";
import {
  allocatePort,
  browserControlHealthy,
  configureAndLaunch,
  createSimulator,
  describeSimulatorUi,
  getHostMemory,
  getMetroListeners,
  getProcesses,
  getSimSlimInventory,
  getSimulatorCreationOptions,
  getSimulatorViewer,
  getSimulators,
  getTopProcesses,
  getWorktrees,
  isPortAvailable,
  isProcessRunning,
  metroHealthy,
  run,
  screenshot,
  sendSimulatorInput,
  simulatorAction,
  startBrowserControl,
  startMetro,
  stopManagedMetro,
  type SimulatorInput,
} from "./system";

const toolDirectory = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = PROJECT_ROOT;
const projects = new FleetProjects(PROJECTS, DEFAULT_PROJECT, additionalProjectRoots(FLEET_CONFIG.stateDirectory));

function fleetPools(): LanesConfig {
  const pools: LanesConfig = {};
  for (const project of projects.all()) {
    const lanes = projectLanes(project);
    for (const platform of Object.values(LANE_POOL_KEYS)) {
      for (const key of Object.values(platform)) {
        const names = lanes?.[key];
        if (names) pools[key] = [...new Set([...(pools[key] ?? []), ...names])];
      }
    }
  }
  return pools;
}

function projectForRequest(url: URL): Project {
  const worktree = url.searchParams.get("worktreePath");
  return worktree ? projects.forWorktree(worktree) : DEFAULT_PROJECT;
}
// The built dashboard (dashboard/ → dist/dashboard) is preferred; the legacy
// single-file page remains as a fallback for source checkouts without a build.
const dashboardDirectory = path.resolve(toolDirectory, "../dist/dashboard");
const dashboardSource = path.resolve(toolDirectory, "../dashboard");

/**
 * Published packages ship the built dashboard. A git checkout builds it on the
 * first `serve` so `bun install -g github:...` and local clones work unchanged.
 */
function ensureDashboardBuilt(): void {
  if (fs.existsSync(path.join(dashboardDirectory, "index.html"))) return;
  if (!fs.existsSync(path.join(dashboardSource, "package.json"))) return;
  console.log("Building the dashboard (first run)…");
  for (const args of [["install", "--frozen-lockfile"], ["run", "build"]]) {
    const result = spawnSync(process.execPath, args, { cwd: dashboardSource, stdio: "inherit" });
    if (result.status !== 0) {
      console.error(`Dashboard build failed (bun ${args.join(" ")}); the API still works.`);
      return;
    }
  }
}
ensureDashboardBuilt();

const DASHBOARD_MISSING = `<!doctype html><html lang="en"><meta charset="utf-8"><title>simfleet</title>
<body style="font:15px system-ui;margin:3rem;max-width:40rem;line-height:1.5">
<h1>simfleet</h1><p>The API is running, but the dashboard is not built. Run
<code>bun run build:dashboard</code> in the simfleet package and reload.</p></body></html>`;
/** Changes whenever the dashboard is rebuilt, so open tabs can reload themselves. */
function dashboardBuild(): string {
  const built = path.join(dashboardDirectory, "index.html");
  return String(fs.existsSync(built) ? fs.statSync(built).mtimeMs : 0);
}

function dashboardIndex(): string {
  const built = path.join(dashboardDirectory, "index.html");
  return fs.existsSync(built) ? fs.readFileSync(built, "utf8") : DASHBOARD_MISSING;
}
const staticContentTypes: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json",
};
function staticDashboardFile(pathname: string): Response | null {
  if (pathname === "/" || pathname.startsWith("/api/")) return null;
  const file = path.resolve(dashboardDirectory, `.${pathname}`);
  if (!file.startsWith(`${dashboardDirectory}${path.sep}`) || !fs.existsSync(file)) return null;
  if (!fs.statSync(file).isFile()) return null;
  return new Response(Bun.file(file), {
    headers: {
      "content-type": staticContentTypes[path.extname(file)] || "application/octet-stream",
      "cache-control": pathname.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    },
  });
}
const browserControl = await startBrowserControl();
let sessionMutationQueue: Promise<void> = Promise.resolve();
const simulatorOperations = new Map<
  string,
  {
    action: SimulatorAction;
    startedAt: string;
    promise: Promise<void>;
  }
>();
type NativeEnsureJob = {
  id: string;
  worktreePath: string;
  simulatorUdid: string;
  mode: "debug" | "release";
  status: "running" | "complete" | "failed";
  startedAt: string;
  result?: Awaited<ReturnType<typeof ensureNativeShell>>;
  error?: string;
};
const nativeEnsureJobs = new Map<string, NativeEnsureJob>();
type LaneLaunchJob = {
  id: string;
  laneId: string;
  status: "running" | "complete" | "failed";
  startedAt: string;
  result?: Record<string, unknown>;
  error?: string;
};
const laneLaunchJobs = new Map<string, LaneLaunchJob>();
type SimulatorAction = "boot" | "boot-stock" | "shutdown" | "open" | "slim" | "restore";
type SimulatorActionJob = {
  id: string;
  simulatorUdid: string;
  action: SimulatorAction;
  status: "running" | "complete" | "failed";
  startedAt: string;
  result?: { ok: true; action: SimulatorAction; simulatorUdid: string };
  error?: string;
};
const simulatorActionJobs = new Map<string, SimulatorActionJob>();
type EmulatorActionJob = {
  id: string;
  avd: string;
  action: EmulatorAction;
  status: "running" | "complete" | "failed";
  startedAt: string;
  result?: { ok: true; action: EmulatorAction; avd: string };
  error?: string;
};
const emulatorActionJobs = new Map<string, EmulatorActionJob>();
const emulatorOperations = new Map<
  string,
  { action: EmulatorAction; startedAt: string; promise: Promise<void> }
>();
// avdslim picks the next free console port when it starts an emulator, so two
// concurrent boots could race for the same port. Boots are serialized.
let emulatorBootQueue: Promise<void> = Promise.resolve();
let cachedStatus: { expiresAt: number; payload: unknown } | null = null;
let statusRequest: Promise<unknown> | null = null;
let statusRevision = 0;
const STATUS_DEADLINE_MS = 20_000;

class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Device modules signal client errors (wrong state, bad input) with a status. */
function statusFromError(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 600 ? status : 500;
}

function serializeSessionMutation<T>(operation: () => Promise<T>): Promise<T> {
  const result = sessionMutationQueue.then(operation, operation);
  sessionMutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function withDeadline<T>(promise: Promise<T>, deadlineMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new HttpError(`${label} did not settle within ${deadlineMs}ms`, 504)),
      deadlineMs,
    );
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function invalidateStatus(): void {
  statusRevision += 1;
  cachedStatus = null;
}

function json(data: unknown, init: ResponseInit = {}): Response {
  return Response.json(data, {
    ...init,
    headers: { "cache-control": "no-store", ...init.headers },
  });
}

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    throw new Error("Expected a JSON request body");
  }
}

function missingLane(id: string): HttpError {
  const ended = endedLane(id);
  return ended ? new HttpError(endedLaneMessage(ended), 410) : new HttpError(`Unknown fleet lane ${id}`, 404);
}

function missingLaneResponse(id: string): Response {
  const missing = missingLane(id);
  return errorResponse(missing, missing.status);
}

function errorResponse(error: unknown, status = 400): Response {
  const message = error instanceof Error ? error.message : String(error);
  return json({ error: message }, { status });
}

function sessionId(branch: string, simulatorUdid: string): string {
  const branchPart = branch
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  return `${branchPart || "lane"}-${simulatorUdid.slice(0, 8)}-${Date.now().toString(36)}`;
}

function sessionIsActive(session: FleetSession): boolean {
  return (
    session.port === null || (session.metroPid !== null && isProcessRunning(session.metroPid))
  );
}

function agentsByDevice(
  simulators: { udid: string }[],
  emulators: { avd: string }[],
  sessions: FleetSession[],
  agentSessions: ReturnType<typeof getAgentSessions>,
) {
  return attributeAgents(
    [
      ...simulators.map((simulator) => simulator.udid),
      ...emulators.map((emulator) => emulator.avd),
    ],
    sessions.filter(sessionIsActive),
    agentSessions,
  );
}

async function agentsPayload() {
  const processes = await getProcesses();
  const [simulators, emulators] = await Promise.all([
    getSimulators(processes),
    getEmulators(processes).catch(() => []),
  ]);
  const agentSessions = getAgentSessions();
  const deviceAgents = agentsByDevice(simulators, emulators, loadState().sessions, agentSessions);
  const devices = [
    ...simulators.map((device) => ({
      platform: "ios",
      deviceId: device.udid,
      name: device.name,
      state: device.state,
      agents: deviceAgents.get(device.udid) || [],
    })),
    ...emulators.map((device) => ({
      platform: "android",
      deviceId: device.avd,
      name: device.displayName,
      state: device.state,
      agents: deviceAgents.get(device.avd) || [],
    })),
  ];
  return { sessions: agentSessions, devices };
}

const oneInstallations = new OneInstallations(activeLanes);

function listedSessions(sessions: FleetSession[]) {
  const oneRoots = new Set(projects.all().filter((project) => project.framework === "one").map((project) => project.root));
  return Promise.all(
    sessions.map(async (session) => ({
      ...session,
      platform: sessionPlatform(session),
      processRunning: session.metroPid !== null && isProcessRunning(session.metroPid),
      healthy: session.port === null && session.projectRoot && oneRoots.has(session.projectRoot)
        ? oneInstallations.ready(session)
        : session.port === null || (await metroHealthy(session.port)),
    })),
  );
}

async function statusPayload() {
  const processes = await getProcesses();
  const [memory, worktrees, simulators, metroListeners, topProcesses, emulators, androidToolchain] =
    await Promise.all([
      getHostMemory(),
      Promise.all(projects.all().map(async (project) =>
        (await getWorktrees(project)).map(worktree => ({ ...worktree, projectRoot: project.root })),
      )),
      getSimulators(processes),
      getMetroListeners(processes),
      getTopProcesses(processes),
      getEmulators(processes).catch(() => []),
      getAndroidToolchain(),
    ]);
  const [simSlim, simulatorViewer] = await Promise.all([getSimSlimInventory(), getSimulatorViewer()]);
  const simulatorsWithSlimState = simulators.map((simulator) => ({
    ...simulator,
    simSlim: simSlim.devices.find((device) => device.udid === simulator.udid) || null,
    operation: simulatorOperations.has(simulator.udid)
      ? {
          action: simulatorOperations.get(simulator.udid)!.action,
          startedAt: simulatorOperations.get(simulator.udid)!.startedAt,
        }
      : null,
  }));
  const state = loadState();
  const unhealthyById = new Map(
    (state.unhealthyDevices || []).map((entry) => [entry.deviceId, entry]),
  );
  const agentSessions = getAgentSessions();
  const deviceAgents = agentsByDevice(simulators, emulators, state.sessions, agentSessions);
  const sessions = await listedSessions(state.sessions);
  return {
    generatedAt: new Date().toISOString(),
    repoRoot,
    projectName: PROJECT_CONFIG.projectName,
    dashboardBuild: dashboardBuild(),
    config: {
      framework: DEFAULT_PROJECT.framework,
      variants: DEFAULT_PROJECT.variants,
      nativeAuth: PROJECT_CONFIG.nativeAuth ?? null,
      appProcessNames: PROJECT_CONFIG.appProcessNames || [],
      metroMaxWorkers: FLEET_CONFIG.metroMaxWorkers,
      screenshotRefreshMs: FLEET_CONFIG.screenshotRefreshMs,
    },
    memory,
    worktrees: worktrees.flat(),
    projects: projects.all().map(({ root, name, framework, variants }) => ({ root, name, framework, variants })),
    simulators: simulatorsWithSlimState.map((simulator) => ({
      ...simulator,
      platform: "ios" as const,
      agents: deviceAgents.get(simulator.udid) || [],
      unhealthy: unhealthyById.get(simulator.udid) || null,
    })),
    simSlim,
    simulatorViewer,
    emulators: emulators.map((emulator) => ({
      ...emulator,
      operation: emulatorOperations.has(emulator.avd)
        ? {
            action: emulatorOperations.get(emulator.avd)!.action,
            startedAt: emulatorOperations.get(emulator.avd)!.startedAt,
          }
        : null,
      agents: deviceAgents.get(emulator.avd) || [],
      unhealthy: unhealthyById.get(emulator.avd) || null,
    })),
    android: androidToolchain,
    autoSlim: {
      enabled: autoSlimEnabled,
      iosFreshBootSeconds: IOS_FRESH_BOOT_SECONDS,
      devices: autoSlimReport,
      optOuts: slimOptOuts(),
    },
    agentSessions,
    simulatorControl: {
      available: browserControl.installed,
      port: browserControl.port,
      running: await browserControlHealthy(),
      streamEndpoint: "/api/v1/simulators/{udid}/stream?format=mjpeg&version=v2",
    },
    metroListeners,
    topProcesses,
    sessions,
  };
}

async function readStatusPayload(): Promise<Awaited<ReturnType<typeof statusPayload>>> {
  if (cachedStatus && cachedStatus.expiresAt > Date.now()) {
    return cachedStatus.payload as Awaited<ReturnType<typeof statusPayload>>;
  }
  if (statusRequest) {
    return statusRequest as Promise<Awaited<ReturnType<typeof statusPayload>>>;
  }
  const requestRevision = statusRevision;
  statusRequest = withDeadline(statusPayload(), STATUS_DEADLINE_MS, "status payload");
  try {
    const payload = await statusRequest;
    if (requestRevision === statusRevision) {
      cachedStatus = { expiresAt: Date.now() + 3000, payload };
    }
    return payload as Awaited<ReturnType<typeof statusPayload>>;
  } finally {
    statusRequest = null;
  }
}

async function runSimulatorAction(action: SimulatorAction, udid: string, project = DEFAULT_PROJECT): Promise<void> {
  const active = simulatorOperations.get(udid);
  if (active) {
    console.info(
      `${new Date().toISOString()} [sim-fleet] simulator-operation`,
      JSON.stringify({
        event: "deduplicated",
        udid,
        requestedAction: action,
        activeAction: active.action,
      }),
    );
    if (active.action === action) return active.promise;
    throw new HttpError(
      `Simulator ${udid} is already running ${active.action}; wait for that operation to finish`,
      409,
    );
  }

  const operationId = `${udid.slice(0, 8)}-${action}-${Date.now().toString(36)}`;
  const startedAtMs = Date.now();
  const operation = simulatorAction(action, udid, project);
  simulatorOperations.set(udid, {
    action,
    startedAt: new Date().toISOString(),
    promise: operation,
  });
  invalidateStatus();
  console.info(
    `${new Date().toISOString()} [sim-fleet] simulator-operation`,
    JSON.stringify({ event: "started", operationId, udid, action }),
  );
  try {
    await operation;
    recordSlimIntent(udid, "ios", action);
    recordFleetBoot(udid, "ios", action);
    console.info(
      `${new Date().toISOString()} [sim-fleet] simulator-operation`,
      JSON.stringify({
        event: "completed",
        operationId,
        udid,
        action,
        durationMs: Date.now() - startedAtMs,
      }),
    );
  } catch (error) {
    console.error(
      `${new Date().toISOString()} [sim-fleet] simulator-operation`,
      JSON.stringify({
        event: "failed",
        operationId,
        udid,
        action,
        durationMs: Date.now() - startedAtMs,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    throw error;
  } finally {
    simulatorOperations.delete(udid);
    invalidateStatus();
  }
}

/**
 * Devices are slim by default. Restoring or booting stock records an explicit
 * opt-out that auto-slim respects; slimming or a normal boot clears it.
 */
function recordSlimIntent(deviceId: string, platform: DevicePlatform, action: string): void {
  if (action === "restore" || action === "boot-stock") setSlimOptOut(deviceId, platform, true);
  if (action === "slim" || action === "boot") setSlimOptOut(deviceId, platform, false);
}

function recordFleetBoot(deviceId: string, platform: DevicePlatform, action: string): void {
  if (action === "boot" || action === "boot-stock") setFleetBooted(deviceId, platform, true);
  if (action === "shutdown") setFleetBooted(deviceId, platform, false);
}

async function runEmulatorAction(
  action: EmulatorAction,
  avd: string,
  options: EmulatorActionOptions,
  project = DEFAULT_PROJECT,
): Promise<void> {
  const active = emulatorOperations.get(avd);
  if (active) {
    if (active.action === action) return active.promise;
    throw new HttpError(
      `Emulator ${avd} is already running ${active.action}; wait for it to finish`,
      409,
    );
  }
  if (action === "shutdown") closeAndroidStream(avd);
  const needsBootSlot = action === "boot" || action === "slim";
  const operation = needsBootSlot
    ? (emulatorBootQueue = emulatorBootQueue.then(
        () => emulatorAction(action, avd, options, project),
        () => emulatorAction(action, avd, options, project),
      ))
    : emulatorAction(action, avd, options, project);
  emulatorOperations.set(avd, { action, startedAt: new Date().toISOString(), promise: operation });
  invalidateStatus();
  const startedAtMs = Date.now();
  try {
    await operation;
    if (action === "boot") clearBootTimeout(avd);
    recordSlimIntent(avd, "android", options.stock && action === "boot" ? "boot-stock" : action);
    recordFleetBoot(avd, "android", action);
    console.info(
      `${new Date().toISOString()} [sim-fleet] emulator-operation`,
      JSON.stringify({ event: "completed", avd, action, durationMs: Date.now() - startedAtMs }),
    );
  } catch (error) {
    console.error(
      `${new Date().toISOString()} [sim-fleet] emulator-operation`,
      JSON.stringify({
        event: "failed",
        avd,
        action,
        durationMs: Date.now() - startedAtMs,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    throw error;
  } finally {
    emulatorOperations.delete(avd);
    invalidateStatus();
  }
}

const UUID_PATTERN = /^[A-F0-9]{8}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{12}$/i;

function devicePlatformFor(deviceId: string, requested?: unknown): DevicePlatform {
  if (requested === "ios" || requested === "android") return requested;
  if (UUID_PATTERN.test(deviceId)) return "ios";
  if (listInstalledAvds().some((avd) => avd.name === deviceId)) return "android";
  throw new HttpError(`Unknown device ${deviceId}: not a simulator UDID or installed AVD`, 404);
}

/** Records which agent session drove a device, from the CLI's identity headers. */
function recordTouch(request: Request, deviceId: string, platform: DevicePlatform): void {
  const agent = request.headers.get(AGENT_HEADER);
  const sessionId = request.headers.get(SESSION_HEADER);
  if (!agent || !sessionId || !/^[\w.-]{1,40}$/.test(agent) || sessionId.length > 200) return;
  try {
    recordAttachment({ deviceId, platform, agent, sessionId, source: "touch" });
  } catch (error) {
    console.warn("[sim-fleet] could not record agent touch", error);
  }
}

function requestIdentity(request: Request): AgentIdentity | null {
  const agent = request.headers.get(AGENT_HEADER);
  const sessionId = request.headers.get(SESSION_HEADER);
  if (!agent || !sessionId || !/^[\w.-]{1,40}$/.test(agent) || sessionId.length > 200) return null;
  return { agent, sessionId };
}

function activeLanes(): FleetSession[] {
  return loadState().sessions.filter(sessionIsActive);
}

function assertDeviceFree(deviceId: string, caller: AgentIdentity | null): void {
  const others = holdersOtherThan(deviceHolders(deviceId, activeLanes()), caller);
  if (others.length) {
    const names = new Set(others.map((holder) => `${holder.agent}:${holder.sessionId}`));
    throw new HttpError(`Device ${deviceId} is held by ${[...names].join(", ")}`, 409);
  }
}

function requestFromDashboard(request: Request): boolean {
  return request.headers.get(OPERATOR_HEADER) === "dashboard";
}

function assertCallerMayDrive(request: Request, deviceId: string): void {
  if (requestFromDashboard(request)) return;
  assertDeviceFree(deviceId, requestIdentity(request));
}

function assertCallerMayWatch(request: Request, deviceId: string): void {
  const caller = requestIdentity(request);
  if (caller) assertDeviceFree(deviceId, caller);
}

type LaneInput = {
  worktreePath: string;
  simulatorUdid: string;
  platform: DevicePlatform;
  environment: AppEnvironment;
  mode: BuildMode;
  preferredPort?: unknown;
  owner: AgentIdentity | null;
  bootedByLane?: boolean;
  stock?: boolean;
  tablet?: boolean;
  metroEnv?: MetroEnv;
};

function replacesBootedLane(sessions: FleetSession[], input: LaneInput): boolean {
  return sessions.some(
    (session) =>
      session.simulatorUdid === input.simulatorUdid &&
      session.bootedByLane &&
      session.owner &&
      input.owner &&
      sameAgent(session.owner, input.owner),
  );
}

function usesMetro(project: Project, mode: string): boolean {
  return project.framework !== "one" && mode === "debug";
}

function assertLanePlatform(project: Project, platform: DevicePlatform): void {
  if (project.framework === "one" && platform !== "ios") {
    throw new HttpError("One lanes support iOS simulators only", 400);
  }
}

async function createLane(input: LaneInput): Promise<FleetSession> {
  const { platform } = input;
  const project = projects.forWorktree(input.worktreePath);
  assertLanePlatform(project, platform);
  if (platform === "android" && input.mode === "release") {
    throw new HttpError(
      "Android release lanes are not supported yet; start a debug lane on the emulator instead",
      400,
    );
  }
  const worktrees = await getWorktrees(project);
  const worktree = worktrees.find((candidate) => candidate.path === input.worktreePath);
  if (!worktree) throw new HttpError("Unknown worktree path", 400);
  const currentState = loadState();
  const slot: LaneSlot = { worktreePath: worktree.path, platform, owner: input.owner };
  if (
    currentState.sessions.some(
      (session) => sessionIsActive(session) && occupiesSlot(session, slot),
    )
  ) {
    throw new HttpError(`This worktree already has a managed ${platform} lane`, 400);
  }
  if (
    currentState.sessions.some(
      (session) => session.simulatorUdid === input.simulatorUdid && sessionIsActive(session),
    )
  ) {
    throw new HttpError("This device is already assigned to a managed lane", 400);
  }
  assertDeviceFree(input.simulatorUdid, input.owner);
  const variant = project.getVariant(input.environment, input.mode);
  let port: number | null = null;
  if (!usesMetro(project, input.mode) && input.preferredPort !== undefined) {
    throw new HttpError("Embedded lanes do not lease a Metro port", 400);
  }
  if (input.preferredPort !== undefined) {
    if (!Number.isInteger(input.preferredPort)) {
      throw new HttpError("preferredPort must be an integer", 400);
    }
    port = Number(input.preferredPort);
    const [start, end] = variant.portRange;
    if (port < start || port > end) {
      throw new HttpError(`preferredPort must be within ${start}-${end} for this variant`, 400);
    }
    if (
      currentState.sessions.some((session) => session.port === port && sessionIsActive(session)) ||
      !(await isPortAvailable(port))
    ) {
      throw new HttpError(`Metro port ${port} is already in use`, 409);
    }
  } else if (usesMetro(project, input.mode)) {
    port = await allocatePort(variant.portRange, currentState.sessions);
  }
  const id = sessionId(worktree.branch, input.simulatorUdid);
  const base: FleetSession = {
    id,
    platform,
    branch: worktree.branch,
    worktreePath: worktree.path,
    simulatorUdid: input.simulatorUdid,
    environment: input.environment,
    mode: input.mode,
    bundleId: nativeIdentifierFor(project, platform, input.mode),
    projectRoot: project.root,
    agentDeviceStateDir: agentDeviceStateDirectory(FLEET_CONFIG.stateDirectory, id),
    port,
    metroPid: null,
    logPath: logPathFor(id),
    startedAt: new Date().toISOString(),
    ...(input.owner ? { owner: input.owner } : {}),
    ...(input.bootedByLane || replacesBootedLane(currentState.sessions, input)
      ? { bootedByLane: true }
      : {}),
    ...(input.stock ? { stock: true } : {}),
    ...(input.tablet ? { tablet: true } : {}),
    ...(input.metroEnv && Object.keys(input.metroEnv).length ? { metroEnv: input.metroEnv } : {}),
  };
  const session: FleetSession =
    port === null ? base : { ...base, metroPid: startMetro({ ...base, port }, project) };
  updateState((state) => {
    state.sessions = state.sessions.filter(
      (existing) =>
        !occupiesSlot(existing, slot) && existing.simulatorUdid !== session.simulatorUdid,
    );
    state.sessions.push(session);
  });
  if (input.owner) {
    recordAttachment({ deviceId: session.simulatorUdid, platform, ...input.owner, source: "claim" });
  }
  invalidateStatus();
  return session;
}

async function startSession(request: Request): Promise<Response> {
  if (!requestFromDashboard(request)) {
    return errorResponse("Only the dashboard starts a lane on a chosen device; agents use `simfleet lane up`", 403);
  }
  const input = await body(request);
  if (
    typeof input.worktreePath !== "string" ||
    typeof input.simulatorUdid !== "string" ||
    !isAppEnvironment(input.environment) ||
    !isBuildMode(input.mode)
  ) {
    return errorResponse("worktreePath, simulatorUdid, environment, and mode are required");
  }
  const session = await createLane({
    worktreePath: input.worktreePath,
    simulatorUdid: input.simulatorUdid,
    platform: devicePlatformFor(input.simulatorUdid, input.platform),
    environment: input.environment,
    mode: input.mode,
    preferredPort: input.preferredPort,
    owner: requestIdentity(request),
  });
  recordTouch(request, session.simulatorUdid, sessionPlatform(session));
  return json({ session }, { status: 201 });
}

async function shutdownDevice(deviceId: string, platform: DevicePlatform): Promise<void> {
  const operations = platform === "android" ? emulatorOperations : simulatorOperations;
  await operations.get(deviceId)?.promise.catch(() => undefined);
  if (platform === "android") await runEmulatorAction("shutdown", deviceId, {});
  else await runSimulatorAction("shutdown", deviceId);
}

/**
 * Stopping a lane returns everything it took: the Metro process and port, the
 * owner's claim, and the device itself when the lane booted it. The device
 * shuts down outside the session lock so other lanes are not held up by it.
 */
async function stopLane(
  session: FleetSession,
  reason: LaneEndReason,
): Promise<{ deviceShutdown: boolean }> {
  const release = () => releaseLane(session, reason);
  return session.port === null ? oneInstallations.stop(session, release) : release();
}

async function releaseLane(session: FleetSession, reason: LaneEndReason): Promise<{ deviceShutdown: boolean }> {
  const platform = sessionPlatform(session);
  const stopped = await serializeSessionMutation(async () => {
    if (!loadState().sessions.some((candidate) => candidate.id === session.id)) return false;
    await stopManagedMetro(session).catch((error) =>
      console.warn("[sim-fleet] lane Metro was not stopped", session.id, error),
    );
    if (platform === "android") await removeLaneReverse(session).catch(() => undefined);
    updateState((state) => {
      state.sessions = state.sessions.filter((candidate) => candidate.id !== session.id);
      state.endedLanes = withEndedLane(state.endedLanes || [], {
        id: session.id,
        reason,
        endedAt: new Date().toISOString(),
      });
    });
    if (session.owner) {
      releaseAttachment(session.simulatorUdid, session.owner.agent, session.owner.sessionId);
    }
    invalidateStatus();
    return true;
  });
  if (!stopped) return { deviceShutdown: false };
  const agentDevice = await releaseLaneAgentDeviceState(
    laneAgentDeviceStateDirectory(session, FLEET_CONFIG.stateDirectory),
  );
  if (!agentDevice.released) {
    console.warn("[sim-fleet] lane agent-device daemon was not stopped", session.id, agentDevice.error);
  }
  if (!session.bootedByLane) return { deviceShutdown: false };
  await shutdownDevice(session.simulatorUdid, platform);
  return { deviceShutdown: true };
}

async function stopSession(
  id: string,
  caller: AgentIdentity | null,
  fromDashboard: boolean,
): Promise<Response> {
  const session = loadState().sessions.find((candidate) => candidate.id === id);
  if (!session) {
    const ended = endedLane(id);
    if (ended) return json({ stopped: id, alreadyEnded: endedLaneMessage(ended) });
    return errorResponse(missingLane(id), 404);
  }
  const refusal = laneStopRefusal(
    id,
    session.owner,
    caller,
    session.owner ? agentHoldsLease(session.owner) : false,
    fromDashboard,
  );
  if (refusal) return errorResponse(refusal, caller ? 409 : 400);
  return json({ stopped: id, ...(await stopLane(session, "stopped")) });
}

const METRO_PORT_RELEASE_MS = 15_000;

async function waitForPortRelease(port: number): Promise<boolean> {
  const deadline = Date.now() + METRO_PORT_RELEASE_MS;
  while (!(await isPortAvailable(port))) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return true;
}

/**
 * Points a lane at another worktree without giving anything up: the device,
 * the claim, the lane id, its agent-device state, and the Metro port stay;
 * only Metro restarts from the other worktree. Installing that worktree's
 * native build is left to `native ensure`, which is a no-op when it matches.
 */
async function switchLane(
  id: string,
  worktreePath: string,
  caller: AgentIdentity | null,
  fromDashboard: boolean,
): Promise<{ lane: FleetSession } & Record<string, unknown>> {
  const switched = await serializeSessionMutation(async () => {
    const session = loadState().sessions.find((candidate) => candidate.id === id);
    if (!session) throw missingLane(id);
    const refusal = laneStopRefusal(
      id,
      session.owner,
      caller,
      session.owner ? agentHoldsLease(session.owner) : false,
      fromDashboard,
    );
    if (refusal) throw new HttpError(refusal, caller ? 409 : 400);
    if (session.mode !== "debug" || session.port === null) {
      throw new HttpError("Switching worktrees requires a Metro lane", 409);
    }
    const project = laneProject(session);
    const worktree = (await getWorktrees(project)).find(
      (candidate) => candidate.path === worktreePath,
    );
    if (!worktree) throw new HttpError(`Unknown worktree path ${worktreePath}`, 400);
    if (worktree.path === session.worktreePath && sessionIsActive(session)) return session;
    const platform = sessionPlatform(session);
    const slot: LaneSlot = { worktreePath: worktree.path, platform, owner: session.owner ?? null };
    const occupied = activeLanes().find((lane) => lane.id !== session.id && occupiesSlot(lane, slot));
    if (occupied) {
      throw new HttpError(`${worktree.path} already has ${platform} lane ${occupied.id}`, 409);
    }
    await stopManagedMetro(session);
    if (!(await waitForPortRelease(session.port))) {
      throw new HttpError(`Metro port ${session.port} did not free after stopping Metro`, 409);
    }
    const moved: FleetSession = {
      ...session,
      branch: worktree.branch,
      worktreePath: worktree.path,
      metroPid: null,
    };
    fs.appendFileSync(session.logPath, `\n[simfleet] lane switch to ${worktree.path}\n`);
    moved.metroPid = startMetro({ ...moved, port: session.port }, project);
    updateState((state) => {
      state.sessions = state.sessions.map((candidate) => (candidate.id === id ? moved : candidate));
    });
    invalidateStatus();
    return moved;
  });
  if (!(await waitForMetro(switched, 120_000))) {
    throw new Error(`Metro did not become ready on port ${switched.port}; see ${switched.logPath}`);
  }
  const platform = sessionPlatform(switched);
  const nativeTarget =
    platform === "android"
      ? (await serialForAvd(switched.simulatorUdid)) || switched.simulatorUdid
      : switched.simulatorUdid;
  return {
    lane: switched,
    laneId: switched.id,
    worktreePath: switched.worktreePath,
    branch: switched.branch,
    port: switched.port,
    next: [
      `simfleet native ensure ${switched.worktreePath} ${nativeTarget} debug`,
      `simfleet lane launch ${switched.id} --wait`,
    ],
  };
}

type LaneAcquireJob = {
  id: string;
  status: "running" | "complete" | "failed";
  startedAt: string;
  result?: unknown;
  error?: string;
  poolHolders?: string[];
};
const laneAcquireJobs = new Map<string, LaneAcquireJob>();

async function laneDevices(platform: DevicePlatform): Promise<LaneDeviceCandidate[]> {
  const processes = await getProcesses();
  if (platform === "android") {
    return (await getEmulators(processes)).map((emulator) => ({
      id: emulator.avd,
      name: emulator.avd,
      state: emulator.state,
    }));
  }
  return (await getSimulators(processes)).map((simulator) => ({
    id: simulator.udid,
    name: simulator.name,
    state: simulator.state,
    runtime: simulator.runtime,
  }));
}

function deviceUnavailableReason(deviceId: string, lanes: FleetSession[]): string {
  const lane = lanes.find((candidate) => candidate.simulatorUdid === deviceId);
  if (lane) {
    const owner = lane.owner ? ` (${lane.owner.agent}:${lane.owner.sessionId})` : "";
    return `in lane ${lane.id}${owner}`;
  }
  const holders = new Set(
    deviceHolders(deviceId, lanes).map((holder) => `${holder.agent}:${holder.sessionId}`),
  );
  if (holders.size) return `held by ${[...holders].join(", ")}`;
  const operation = emulatorOperations.get(deviceId) || simulatorOperations.get(deviceId);
  if (operation) return `running ${operation.action}`;
  const unhealthy = unhealthyDevices().find((entry) => entry.deviceId === deviceId);
  if (unhealthy) return `unhealthy: ${unhealthy.causes.join("; ")}`;
  return "booted outside the fleet";
}

type AcquireInput = {
  worktreePath: string;
  platform: DevicePlatform;
  environment: AppEnvironment;
  deviceId?: string;
  kind: LaneKind;
  owner: AgentIdentity;
  metroEnv: MetroEnv;
};

/**
 * Picks a device and leases a port in one serialized step, so concurrent
 * agents never race for either. The owner's claim keeps other lanes off the
 * device while it boots outside the lock.
 */
function reserveLane(
  input: AcquireInput,
): Promise<{ session: FleetSession; needsBoot: boolean; reused: boolean }> {
  return serializeSessionMutation(async () => {
    const project = projects.forWorktree(input.worktreePath);
    assertLanePlatform(project, input.platform);
    const slot: LaneSlot = {
      worktreePath: input.worktreePath,
      platform: input.platform,
      owner: input.owner,
    };
    const existing = activeLanes().find((lane) => occupiesSlot(lane, slot));
    if (existing && !existing.owner) {
      throw new HttpError(
        `This worktree already has ${input.platform} lane ${existing.id}, which has no owner (started from the dashboard); stop it first`,
        409,
      );
    }
    if (existing && input.deviceId && existing.simulatorUdid !== input.deviceId) {
      throw new HttpError(
        `This worktree already has a ${input.platform} lane on ${existing.simulatorUdid}; run simfleet lane down first`,
        409,
      );
    }
    if (existing && laneKindFor(existing) !== input.kind) {
      throw new HttpError(
        `This worktree already has a ${laneKindFor(existing)} ${input.platform} lane; run simfleet lane down first`,
        409,
      );
    }
    if (existing && project.framework === "one" && existing.environment !== input.environment) {
      throw new HttpError("This One lane uses a different environment. Run simfleet lane down first.", 409);
    }
    if (existing && project.framework === "one" && oneInstallations.stopping(existing)) {
      throw new HttpError(`One lane ${existing.id} is stopping; run simfleet lane up again once it ends`, 409);
    }
    if (existing && !sameMetroEnv(existing.metroEnv, input.metroEnv)) {
      throw new HttpError(
        `This worktree already has ${input.platform} lane ${existing.id} with Metro env ${describeMetroEnv(existing.metroEnv)}; pass the same --env or run simfleet lane down first`,
        409,
      );
    }
    if (existing) return { session: existing, needsBoot: false, reused: true };
    const lanes = activeLanes();
    const devices = await laneDevices(input.platform);
    const lanePools = projectLanes(project);
    const reservedStock = input.kind === "slim" ? stockPoolMembers(fleetPools()) : new Set<string>();
    const pool = lanePoolCandidates(devices.filter(device => !reservedStock.has(device.name)), lanePools, input.platform, input.kind);
    const candidates = input.deviceId
      ? [
          explicitLaneDevice(
            devices,
            pool,
            lanePools,
            input.platform,
            input.kind,
            input.deviceId,
          ),
        ]
      : pool;
    if (!candidates.length) {
      throw new HttpError(
        `No ${input.kind} ${input.platform} lane device is installed; create the devices the project's lanes config lists`,
        409,
      );
    }
    const unhealthy = new Set(unhealthyDevices().map((entry) => entry.deviceId));
    const device = pickLaneDevice(
      candidates,
      input.owner,
      (deviceId) => deviceHolders(deviceId, lanes),
      (deviceId) => lanes.some((lane) => lane.simulatorUdid === deviceId),
      (deviceId) => !input.deviceId && unhealthy.has(deviceId),
    );
    if (!device) {
      throw new LanePoolFullError(
        `Every ${input.kind} ${input.platform} lane device is taken`,
        candidates.map(
          (candidate) => `${candidate.name} ${deviceUnavailableReason(candidate.id, lanes)}`,
        ),
      );
    }
    const needsBoot = device.state === "Shutdown";
    const session = await createLane({
      worktreePath: input.worktreePath,
      simulatorUdid: device.id,
      platform: input.platform,
      environment: input.environment,
      mode: "debug",
      owner: input.owner,
      bootedByLane: needsBoot,
      stock: input.kind !== "slim",
      tablet: input.kind === "tablet",
      metroEnv: input.metroEnv,
    });
    if (project.framework === "one") oneInstallations.beginPreparation(session);
    return { session, needsBoot, reused: false };
  });
}

async function checkLaneDeviceHealth(session: FleetSession): Promise<DeviceHealthReport> {
  if (sessionPlatform(session) === "ios") {
    const xcrun = (args: string[]) => run("xcrun", args, { timeoutMs: 60_000 });
    return checkIosHealth(xcrun, session.simulatorUdid, session.bundleId);
  }
  const serial = await serialForAvd(session.simulatorUdid);
  if (!serial) throw new Error(`Emulator ${session.simulatorUdid} has no adb serial`);
  return checkAndroidHealth(await adbShellFor(serial), session.simulatorUdid, session.bundleId);
}

function failedHealthCheck(session: FleetSession, error: unknown): DeviceHealthReport {
  return {
    deviceId: session.simulatorUdid,
    platform: sessionPlatform(session),
    healthy: false,
    causes: [`health check failed: ${error instanceof Error ? error.message : String(error)}`],
    repaired: [],
    skipped: [],
    checkedAt: new Date().toISOString(),
  };
}

async function acquireLane(input: AcquireInput): Promise<Record<string, unknown>> {
  const acquired = await acquireHealthyLane({
    explicitDevice: Boolean(input.deviceId),
    reserve: () => reserveLane(input),
    boot: (session) =>
      input.platform === "android"
        ? runEmulatorAction("boot", session.simulatorUdid, {
            headless: true,
            stock: Boolean(session.stock),
          }, laneProject(session))
        : runSimulatorAction(session.stock ? "boot-stock" : "boot", session.simulatorUdid, laneProject(session)),
    release: (session) => stopLane(session, "start-failed"),
    finishPreparation: (session) => oneInstallations.finishPreparation(session),
    checkHealth: (session) =>
      checkLaneDeviceHealth(session).catch((error) => failedHealthCheck(session, error)),
    recordHealth: (deviceId, causes) => {
      recordDeviceHealth(deviceId, input.platform, causes);
      invalidateStatus();
    },
    recordBootTimeout: (deviceId, cause) => {
      recordBootTimeout(deviceId, input.platform, cause);
      invalidateStatus();
    },
    isBootTimeout: (error) => error instanceof EmulatorBootTimeoutError,
  }).catch((error) => {
    if (error instanceof UnhealthyLaneDeviceError) throw new HttpError(error.message, 409);
    throw error;
  });
  return finishLane(input, acquired.reserved, acquired.health, acquired.skippedUnhealthy);
}

async function finishLane(
  input: AcquireInput,
  reserved: { session: FleetSession; reused: boolean },
  health: DeviceHealthReport | null,
  skippedUnhealthy: string[],
): Promise<Record<string, unknown>> {
  const { session } = reserved;
  const stock = Boolean(session.stock);
  if (session.port !== null && !(await waitForMetro(session, 120_000))) {
    await stopLane(session, "start-failed").catch(() => undefined);
    throw new Error(`Metro did not become ready on port ${session.port}; see ${session.logPath}`);
  }
  createAgentDeviceStateDirectory(laneAgentDeviceStateDirectory(session, FLEET_CONFIG.stateDirectory));
  return {
    lane: session,
    ...(await laneConnection(session)),
    ...(health ? { health } : {}),
    ...(skippedUnhealthy.length ? { skippedUnhealthy } : {}),
    reused: reserved.reused,
    bootedByLane: Boolean(session.bootedByLane),
    stock,
    tablet: Boolean(session.tablet),
  };
}

async function laneConnection(session: FleetSession) {
  const platform = sessionPlatform(session);
  const serial = platform === "android" ? await serialForAvd(session.simulatorUdid) : null;
  const agentDeviceStateDir = laneAgentDeviceStateDirectory(session, FLEET_CONFIG.stateDirectory);
  return {
    laneId: session.id,
    platform,
    appId: session.bundleId,
    agentDeviceStateDir,
    agentDeviceEnv: agentDeviceEnvironment(agentDeviceStateDir, platform, session.simulatorUdid, serial),
    deviceId: session.simulatorUdid,
    ...(platform === "android" ? { serial } : {}),
    port: session.port,
    metroUrl: session.port === null ? null : `http://${FLEET_CONFIG.host}:${session.port}`,
    metroEnv: session.metroEnv ?? {},
  };
}

const serializeLaneAcquisition = createLaneAcquisitionQueue();

function startLaneAcquireJob(input: AcquireInput): LaneAcquireJob {
  const job: LaneAcquireJob = {
    id: `acquire-${input.platform}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    status: "running",
    startedAt: new Date().toISOString(),
  };
  for (const [id, finished] of laneAcquireJobs) {
    if (finished.status !== "running" && Date.now() - Date.parse(finished.startedAt) > 3_600_000) {
      laneAcquireJobs.delete(id);
    }
  }
  laneAcquireJobs.set(job.id, job);
  void serializeLaneAcquisition(input, () => acquireLane(input)).then(
    (result) => {
      job.status = "complete";
      job.result = result;
      invalidateStatus();
    },
    (error) => {
      job.status = "failed";
      job.error = error instanceof Error ? error.message : String(error);
      if (error instanceof LanePoolFullError) job.poolHolders = error.holders;
    },
  );
  return job;
}

let reapingLanes = false;
let ownersMissingLastTick = new Set<string>();

/**
 * Lanes whose owning Claude session exited or sat idle past the lease are torn down, device
 * included; dead ownerless lanes are dropped; fleet-booted and pool devices shut down once unattended;
 * Appduct daemons whose worktree or state directory is gone are stopped, and so are agent-device
 * daemons whose lane has ended.
 */
async function reapOrphanedLanes(): Promise<void> {
  if (reapingLanes) return;
  reapingLanes = true;
  try {
    await stopOrphanedLanes();
    await shutDownUnattendedDevices();
    await stopOrphanedAppductDaemons();
    await stopOrphanedLaneAgentDeviceDaemons();
  } finally {
    reapingLanes = false;
  }
}

/**
 * The Claude session registry is rewritten in place, so one read can miss a
 * live session; an owner counts as gone only when two consecutive ticks miss it.
 */
async function stopOrphanedLanes(): Promise<void> {
  const sessions = getAgentSessions();
  const lanes = loadState().sessions;
  const missingOwners = new Set(
    lanes
      .filter((lane) => lane.owner && !agentHoldsLease(lane.owner, sessions))
      .map((lane) => lane.id),
  );
  const orphans = lanes.filter((lane) =>
    lane.owner
      ? missingOwners.has(lane.id) && ownersMissingLastTick.has(lane.id)
      : !sessionIsActive(lane),
  );
  ownersMissingLastTick = missingOwners;
  for (const lane of orphans) {
    const ownerRunning = Boolean(lane.owner && liveSession(lane.owner, sessions));
    const reason = ownerRunning ? "lease-expired" : "orphaned";
    console.info(
      `${new Date().toISOString()} [sim-fleet] lane-reaper`,
      JSON.stringify({ event: reason, laneId: lane.id, owner: lane.owner }),
    );
    await stopLane(lane, reason).catch((error) =>
      console.error("[sim-fleet] lane-reaper failed", lane.id, error),
    );
  }
}

async function reportReaped(event: string, reaping: Promise<object[]>): Promise<void> {
  const reaped = await reaping.catch((error) => {
    console.error(`[sim-fleet] ${event} reaper failed`, error);
    return [];
  });
  for (const entry of reaped) {
    console.info(
      `${new Date().toISOString()} [sim-fleet] lane-reaper`,
      JSON.stringify({ event, ...entry }),
    );
  }
}

async function stopOrphanedAppductDaemons(): Promise<void> {
  await reportReaped("appduct-orphaned", stopStaleAppductDaemons());
}

const reportedAgentDeviceFailures = new Set<string>();

async function stopOrphanedLaneAgentDeviceDaemons(): Promise<void> {
  const state = loadState();
  const migratedFrom = (state.migrations || []).map((migration) => migration.from);
  const roots = agentDeviceStateRoots(state.sessions, FLEET_CONFIG.stateDirectory, migratedFrom);
  const releases = (await Promise.all(roots.map((root) =>
    releaseEndedLaneAgentDeviceStates(root, () => new Set(loadState().sessions.map((lane) => lane.id))),
  ))).flat();
  const newlyFailed = releases.filter(
    (release) => !release.released && !reportedAgentDeviceFailures.has(release.laneId),
  );
  for (const release of releases) {
    if (release.released) reportedAgentDeviceFailures.delete(release.laneId);
    else reportedAgentDeviceFailures.add(release.laneId);
  }
  await reportReaped(
    "agent-device-orphaned",
    Promise.resolve([...releases.filter((release) => release.released), ...newlyFailed]),
  );
}

const unattendedSince = new Map<string, number>();

async function bootedDevices(): Promise<PlatformDevice[]> {
  const processes = await getProcesses();
  const [simulators, emulators] = await Promise.all([
    getSimulators(processes),
    getEmulators(processes).catch(() => []),
  ]);
  return [
    ...simulators.map((simulator) => ({
      id: simulator.udid,
      name: simulator.name,
      state: simulator.state,
      platform: "ios" as const,
    })),
    ...emulators.map((emulator) => ({
      id: emulator.avd,
      name: emulator.avd,
      state: emulator.state,
      platform: "android" as const,
    })),
  ];
}

async function shutDownUnattendedDevices(): Promise<void> {
  const sessions = getAgentSessions();
  const lanes = loadState().sessions;
  const devices = FLEET_CONFIG.managesUnbootedDevices ? await bootedDevices() : [];
  const reapable = reapableDevices(fleetBoots(), devices, fleetPools());
  const reapableIds = new Set(reapable.map((boot) => boot.deviceId));
  for (const deviceId of unattendedSince.keys()) {
    if (!reapableIds.has(deviceId)) unattendedSince.delete(deviceId);
  }
  for (const boot of reapable) {
    const operations = boot.platform === "android" ? emulatorOperations : simulatorOperations;
    if (operations.has(boot.deviceId) || deviceAttended(boot.deviceId, lanes, sessions)) {
      unattendedSince.delete(boot.deviceId);
      continue;
    }
    const since = unattendedSince.get(boot.deviceId) ?? Date.now();
    unattendedSince.set(boot.deviceId, since);
    if (Date.now() - since < IDLE_LEASE_MS) continue;
    unattendedSince.delete(boot.deviceId);
    console.info(
      `${new Date().toISOString()} [sim-fleet] lane-reaper`,
      JSON.stringify({ event: "unattended", deviceId: boot.deviceId, platform: boot.platform }),
    );
    await shutdownDevice(boot.deviceId, boot.platform).catch((error) => {
      console.error("[sim-fleet] unattended shutdown failed", boot.deviceId, error);
      setFleetBooted(boot.deviceId, boot.platform, false);
    });
  }
}

async function waitForMetro(session: FleetSession, timeoutMs = 15_000): Promise<boolean> {
  if (session.port === null) return false;
  const deadline = Date.now() + timeoutMs;
  do {
    if (await metroHealthy(session.port)) return true;
    if (session.metroPid !== null && !isProcessRunning(session.metroPid)) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  return false;
}

function laneProject(session: FleetSession): Project {
  try {
    return session.projectRoot ? projects.forRoot(session.projectRoot) : projects.forWorktree(session.worktreePath);
  } catch (error) {
    if (error instanceof ProjectResolutionError) {
      throw new HttpError(`Lane ${session.id} has no project: ${error.message}`, 409);
    }
    throw error;
  }
}

async function launchLane(id: string): Promise<Record<string, unknown>> {
  const session = loadState().sessions.find((candidate) => candidate.id === id);
  if (!session) throw missingLane(id);
  if (laneProject(session).framework === "one") {
    if (!oneInstallations.ready(session)) {
      throw new HttpError("Run simfleet native ensure for this One lane before launching", 409);
    }
    await launchEmbeddedApp(session.simulatorUdid, session.bundleId);
    return { launched: id, delivery: "embedded", platform: "ios" };
  }
  if (session.mode === "debug" && !(await waitForMetro(session))) {
    throw new HttpError(`Metro on port ${session.port} is not ready yet`, 409);
  }
  if (session.mode === "release") {
    const release = await createRebundledRelease(
      laneProject(session),
      session.worktreePath,
      session.simulatorUdid,
      session.environment,
    );
    return { launched: id, delivery: "embedded-release-bundle", ...release };
  }
  fs.appendFileSync(session.logPath, launchMarker(new Date()));
  if (sessionPlatform(session) === "android") {
    const android = await configureAndLaunchAndroid(session, laneProject(session));
    return { launched: id, delivery: "metro", platform: "android", ...android };
  }
  await configureAndLaunch(session);
  return { launched: id, delivery: "metro", platform: "ios" };
}

function laneBundleStatus(session: FleetSession): ReturnType<typeof bundleStatus> {
  if (session.mode === "release" || session.metroPid === null) {
    throw new HttpError("This lane has no Metro bundle to wait for", 409);
  }
  if (!isProcessRunning(session.metroPid)) {
    return { state: "failed", error: `Metro on port ${session.port} exited; see ${session.logPath}` };
  }
  if (!fs.existsSync(session.logPath)) return { state: "loading" };
  const logIdleMs = Date.now() - fs.statSync(session.logPath).mtimeMs;
  return bundleStatus(fs.readFileSync(session.logPath, "utf8"), logIdleMs);
}

async function launchSession(id: string): Promise<Response> {
  return json(await launchLane(id));
}

function startLaneLaunchJob(laneId: string): LaneLaunchJob {
  const existing = [...laneLaunchJobs.values()].find(
    (job) => job.laneId === laneId && job.status === "running",
  );
  if (existing) return existing;
  const job: LaneLaunchJob = {
    id: `launch-${laneId.slice(0, 28)}-${Date.now().toString(36)}`,
    laneId,
    status: "running",
    startedAt: new Date().toISOString(),
  };
  laneLaunchJobs.set(job.id, job);
  void launchLane(laneId).then(
    (result) => {
      job.status = "complete";
      job.result = result;
      invalidateStatus();
    },
    (error) => {
      job.status = "failed";
      job.error = error instanceof Error ? error.message : String(error);
    },
  );
  return job;
}

function laneDeepLink(session: FleetSession, input: Record<string, unknown>): string {
  if (typeof input.url !== "string" || input.url.trim().length === 0) {
    throw new Error("url is required");
  }
  const requested = input.url.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(requested)) return requested;
  const scheme = laneProject(session).getVariant(session.environment, session.mode).scheme;
  if (!scheme) throw new HttpError("This lane has no URL scheme. Provide an absolute URL.", 400);
  return `${scheme}://${requested.replace(/^\/+/, "")}`;
}

function browserControlTarget(url: URL): URL | null {
  const match = url.pathname.match(
    /^\/api(?:\/v1)?\/simulators\/([A-F0-9-]+)\/(definition|stream)$/i,
  );
  if (!match) return null;
  const extension = match[2] === "definition" ? "definition.json" : "stream";
  const pathname = `/simulators/${match[1]}/${extension}`;
  return new URL(
    `${pathname}${url.search}`,
    `http://${FLEET_CONFIG.host}:${FLEET_CONFIG.browserControlPort}`,
  );
}

const simulatorButtons = new Set([
  "home",
  "lock",
  "power",
  "volume-up",
  "volume-down",
  "action",
  "app-switcher",
  "swipe-to-app-switcher",
  "swipe-to-home",
  "pull-down-to-lock-screen",
  "pull-down-to-notification-center",
]);
const simulatorOrientations = new Set([
  "portrait",
  "landscape-left",
  "landscape-right",
  "portrait-upside-down",
]);

function finiteNumber(input: Record<string, unknown>, name: string): number {
  const value = input[name];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return value;
}

function parseSimulatorInput(input: Record<string, unknown>): SimulatorInput {
  switch (input.kind) {
    case "tap":
    case "double-tap":
      return {
        kind: input.kind,
        x: finiteNumber(input, "x"),
        y: finiteNumber(input, "y"),
        width: finiteNumber(input, "width"),
        height: finiteNumber(input, "height"),
      };
    case "swipe":
      return {
        kind: "swipe",
        startX: finiteNumber(input, "startX"),
        startY: finiteNumber(input, "startY"),
        endX: finiteNumber(input, "endX"),
        endY: finiteNumber(input, "endY"),
        width: finiteNumber(input, "width"),
        height: finiteNumber(input, "height"),
        durationSeconds:
          input.durationSeconds === undefined ? undefined : finiteNumber(input, "durationSeconds"),
      };
    case "text":
      if (typeof input.text !== "string" || input.text.length === 0) {
        throw new Error("text must be a non-empty string");
      }
      return { kind: "text", text: input.text };
    case "key":
      if (typeof input.code !== "string" || input.code.length === 0) {
        throw new Error("code must be a non-empty W3C KeyboardEvent.code string");
      }
      if (
        input.modifiers !== undefined &&
        (!Array.isArray(input.modifiers) ||
          input.modifiers.some((modifier) => typeof modifier !== "string"))
      ) {
        throw new Error("modifiers must be an array of strings");
      }
      return { kind: "key", code: input.code, modifiers: input.modifiers as string[] | undefined };
    case "button":
      if (typeof input.button !== "string" || !simulatorButtons.has(input.button)) {
        throw new Error(`Unsupported simulator button: ${String(input.button)}`);
      }
      return {
        kind: "button",
        button: input.button as Extract<SimulatorInput, { kind: "button" }>["button"],
      };
    case "orientation":
      if (typeof input.orientation !== "string" || !simulatorOrientations.has(input.orientation)) {
        throw new Error(`Unsupported simulator orientation: ${String(input.orientation)}`);
      }
      return {
        kind: "orientation",
        orientation: input.orientation as Extract<
          SimulatorInput,
          { kind: "orientation" }
        >["orientation"],
      };
    case "open-url":
      if (typeof input.url !== "string" || input.url.length === 0) {
        throw new Error("url must be a non-empty string");
      }
      return { kind: "open-url", url: input.url };
    case "shake":
      return { kind: "shake" };
    default:
      throw new Error(`Unsupported simulator input kind: ${String(input.kind)}`);
  }
}

function optionalNumber(input: Record<string, unknown>, name: string): number | undefined {
  return input[name] === undefined ? undefined : finiteNumber(input, name);
}

const androidOrientations = new Set([
  "portrait",
  "landscape-left",
  "landscape-right",
  "portrait-upside-down",
]);

function parseAndroidInput(input: Record<string, unknown>): AndroidInput {
  switch (input.kind) {
    case "tap":
    case "double-tap":
    case "long-press":
      return {
        kind: input.kind,
        x: finiteNumber(input, "x"),
        y: finiteNumber(input, "y"),
        width: optionalNumber(input, "width"),
        height: optionalNumber(input, "height"),
      };
    case "swipe":
      return {
        kind: "swipe",
        startX: finiteNumber(input, "startX"),
        startY: finiteNumber(input, "startY"),
        endX: finiteNumber(input, "endX"),
        endY: finiteNumber(input, "endY"),
        width: optionalNumber(input, "width"),
        height: optionalNumber(input, "height"),
        durationSeconds: optionalNumber(input, "durationSeconds"),
      };
    case "text":
      if (typeof input.text !== "string" || input.text.length === 0) {
        throw new Error("text must be a non-empty string");
      }
      return { kind: "text", text: input.text };
    case "key":
      if (typeof input.code !== "string" || input.code.length === 0) {
        throw new Error("code must be a W3C KeyboardEvent.code, KEYCODE_* name, or keycode number");
      }
      return { kind: "key", code: input.code };
    case "button":
      if (
        typeof input.button !== "string" ||
        !ANDROID_BUTTONS.includes(input.button as AndroidButton)
      ) {
        throw new Error(`Unsupported Android button: ${String(input.button)}`);
      }
      return { kind: "button", button: input.button as AndroidButton };
    case "orientation":
      if (typeof input.orientation !== "string" || !androidOrientations.has(input.orientation)) {
        throw new Error(`Unsupported orientation: ${String(input.orientation)}`);
      }
      return {
        kind: "orientation",
        orientation: input.orientation as Extract<
          AndroidInput,
          { kind: "orientation" }
        >["orientation"],
      };
    case "open-url":
      if (typeof input.url !== "string" || input.url.length === 0) {
        throw new Error("url must be a non-empty string");
      }
      return { kind: "open-url", url: input.url };
    case "dev-menu":
    case "shake":
      return { kind: "dev-menu" };
    default:
      throw new Error(`Unsupported Android input kind: ${String(input.kind)}`);
  }
}

async function portPayload(project: Project) {
  const state = loadState();
  const variants: Array<{
    environment: string;
    mode: string;
    range: readonly [number, number] | null;
    leasedPorts: number[];
    leases: Array<{
      port: number;
      laneId: string;
      mode: string;
      branch: string;
      worktreePath: string;
      simulatorUdid: string;
    }>;
    nextAvailablePort: number | null;
  }> = [];
  for (const [environment, modes] of Object.entries(project.variants)) {
    for (const [mode, variant] of Object.entries(modes)) {
      variants.push({
        environment,
        mode,
        range: usesMetro(project, mode) ? variant.portRange : null,
        leasedPorts: state.sessions
          .filter(
            (session) =>
              session.projectRoot === project.root &&
              session.environment === environment &&
              session.mode === "debug" &&
              session.port !== null &&
              session.metroPid !== null &&
              isProcessRunning(session.metroPid),
          )
          .map((session) => session.port as number),
        leases: state.sessions
          .filter(
            (session) =>
              session.projectRoot === project.root &&
              session.environment === environment &&
              session.mode === "debug" &&
              session.port !== null &&
              session.metroPid !== null &&
              isProcessRunning(session.metroPid),
          )
          .map((session) => ({
            port: session.port as number,
            laneId: session.id,
            mode: session.mode,
            branch: session.branch,
            worktreePath: session.worktreePath,
            simulatorUdid: session.simulatorUdid,
          })),
        nextAvailablePort:
          usesMetro(project, mode)
            ? await allocatePort(variant.portRange, state.sessions).catch(() => null)
            : null,
      });
    }
  }
  return { allocation: "leased-by-lane", variants };
}

function capabilitiesPayload() {
  return {
    apiVersion: "v1",
    transport: "http-and-websocket",
    lifecycleActions: ["boot", "slim", "restore", "shutdown", "open"],
    platforms: {
      ios: {
        lifecycleActions: ["boot", "slim", "restore", "shutdown", "open"],
        deviceId: "simulator UDID",
      },
      android: {
        lifecycleActions: ["boot", "slim", "restore", "shutdown", "tune"],
        deviceId: "AVD name",
        inputKinds: [
          "tap",
          "double-tap",
          "long-press",
          "swipe",
          "text",
          "key",
          "button",
          "orientation",
          "open-url",
          "dev-menu",
        ],
        buttons: ANDROID_BUTTONS,
        coordinateSpace: "device pixels, or a scaled frame when width/height are supplied",
        laneModes: ["debug"],
      },
    },
    agentAttribution: {
      headers: [AGENT_HEADER, SESSION_HEADER],
      sources: ["claim", "touch", "lane-worktree"],
    },
    inputKinds: [
      "tap",
      "double-tap",
      "swipe",
      "text",
      "key",
      "button",
      "orientation",
      "open-url",
      "shake",
    ],
    resources: {
      status: "/api/v1/status",
      ports: "/api/v1/ports",
      lanes: "/api/v1/lanes",
      worktreeCreate: "/api/v1/worktrees",
      simulators: "/api/v1/simulators/{udid}",
      simulatorCreationOptions: "/api/v1/simulator-creation-options",
      nativeBuildPlan: "/api/v1/native-builds/plan?worktreePath=...&mode=debug&simulatorUdid=...",
      nativeBuildEnsure: "/api/v1/native-builds/ensure",
      nativeBuildJob: "/api/v1/native-builds/jobs/{jobId}",
      laneLaunchJob: "/api/v1/lanes/launch-jobs/{jobId}",
      laneBundle: "/api/v1/lanes/{laneId}/bundle",
      laneEnv: "/api/v1/lanes/{laneId}/env",
      laneSwitch: "/api/v1/lanes/{laneId}/switch",
      simulatorActionJob: "/api/v1/simulators/jobs/{jobId}",
      stream: "/api/v1/simulators/{udid}/stream?format=mjpeg&version=v2",
      emulators: "/api/v1/emulators/{avd}",
      emulatorActionJob: "/api/v1/emulators/jobs/{jobId}",
      emulatorScreenshot: "/api/v1/emulators/{avd}/screenshot",
      emulatorStream: "ws /api/v1/emulators/{avd}/stream (H.264 via scrcpy; JSON touch/scroll/key/text/button in)",
      agents: "/api/v1/agents",
      deviceClaim: "/api/v1/devices/{deviceId}/claim",
    },
  };
}

async function proxyBrowserControl(request: Request, target: URL): Promise<Response> {
  const upstream = await fetch(target, {
    method: request.method,
    headers: request.headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "manual",
  });
  const headers = new Headers(upstream.headers);
  if (headers.get("content-type")?.includes("text/html")) {
    headers.delete("content-security-policy");
    headers.delete("x-frame-options");
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

type ControlSocketData =
  | {
      kind: "ios";
      upstreamUrl: string;
      upstream?: WebSocket;
      pending: Array<string | Uint8Array<ArrayBuffer>>;
    }
  | { kind: "android"; avd: string; viewer?: StreamViewer };

const ANDROID_STREAM_PATH = /^\/api\/v1\/emulators\/([^/]+)\/stream$/;

const server = Bun.serve<ControlSocketData>({
  hostname: FLEET_CONFIG.host,
  port: FLEET_CONFIG.dashboardPort,
  idleTimeout: 120,
  async fetch(request) {
    const url = new URL(request.url);
    try {
      const androidStream = url.pathname.match(ANDROID_STREAM_PATH);
      if (androidStream && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const avd = decodeURIComponent(androidStream[1]!);
        if (!isAvdName(avd)) return errorResponse("Invalid AVD name", 400);
        if (!(await androidStreamAvailable())) {
          return errorResponse("scrcpy is not installed; install it with `brew install scrcpy`", 501);
        }
        assertCallerMayWatch(request, avd);
        recordTouch(request, avd, "android");
        if (server.upgrade(request, { data: { kind: "android", avd } })) return;
        return errorResponse("Could not open emulator stream WebSocket", 502);
      }
      const controlTarget = browserControlTarget(url);
      if (controlTarget && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        controlTarget.protocol = controlTarget.protocol === "https:" ? "wss:" : "ws:";
        if (
          server.upgrade(request, {
            data: { kind: "ios", upstreamUrl: controlTarget.toString(), pending: [] },
          })
        ) {
          return;
        }
        return errorResponse("Could not open browser-control WebSocket", 502);
      }
      if (request.method === "GET" && url.pathname === "/") {
        return new Response(dashboardIndex(), {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (request.method === "GET" && (url.pathname === "/api/status" || url.pathname === "/api/v1/status")) {
        const project = projectForRequest(url);
        const status = await readStatusPayload();
        return json({
          ...status,
          repoRoot: project.root,
          projectName: project.name,
          config: {
            ...status.config,
            framework: project.framework,
            variants: project.variants,
            nativeAuth: project.config.nativeAuth ?? null,
            appProcessNames: project.config.appProcessNames ?? [],
          },
        });
      }
      if (request.method === "GET" && url.pathname === "/api/v1/capabilities") {
        return json(capabilitiesPayload());
      }
      if (request.method === "GET" && url.pathname === "/api/v1/ports") {
        return json(await portPayload(projectForRequest(url)));
      }
      if (request.method === "POST" && url.pathname === "/api/v1/worktrees") {
        const input = await body(request);
        if (
          typeof input.name !== "string" ||
          typeof input.branch !== "string" ||
          (input.startPoint !== undefined && typeof input.startPoint !== "string")
        ) {
          return errorResponse("name and branch are required; startPoint is optional");
        }
        const worktree = createFleetWorktree(
          projectForRequest(url),
          input.name,
          input.branch,
          input.startPoint || "HEAD",
        );
        invalidateStatus();
        return json({ worktree }, { status: 201 });
      }
      if (request.method === "GET" && url.pathname === "/api/v1/native-builds/plan") {
        const worktreePath = url.searchParams.get("worktreePath");
        const mode = url.searchParams.get("mode");
        const simulatorUdid = url.searchParams.get("simulatorUdid") || undefined;
        if (!worktreePath || !isBuildMode(mode)) {
          return errorResponse("worktreePath and mode=debug|release are required");
        }
        const project = projects.forWorktree(worktreePath);
        const worktrees = await getWorktrees(project);
        if (!worktrees.some((candidate) => candidate.path === worktreePath)) {
          return errorResponse("Unknown worktree path");
        }
        return json(await nativeBuildPlan(project, worktreePath, mode, simulatorUdid));
      }
      if (request.method === "POST" && url.pathname === "/api/v1/native-builds/ensure") {
        const input = await body(request);
        if (
          typeof input.worktreePath !== "string" ||
          typeof input.simulatorUdid !== "string" ||
          !isBuildMode(input.mode)
        ) {
          return errorResponse("worktreePath, simulatorUdid, and mode=debug|release are required");
        }
        const project = projects.forWorktree(input.worktreePath);
        const worktrees = await getWorktrees(project);
        if (!worktrees.some((candidate) => candidate.path === input.worktreePath)) {
          return errorResponse("Unknown worktree path");
        }
        for (const lane of activeLanes()) {
          const device = sessionPlatform(lane) === "android"
            ? await serialForAvd(lane.simulatorUdid)
            : lane.simulatorUdid;
          if (device !== input.simulatorUdid && lane.simulatorUdid !== input.simulatorUdid) continue;
          if (laneProject(lane).root !== project.root) {
            return errorResponse("This device belongs to a lane in another project", 409);
          }
          assertDeviceFree(lane.simulatorUdid, requestIdentity(request));
        }
        await assertDiskFloor(input.worktreePath);
        const id = `native-${input.mode}-${input.simulatorUdid.slice(0, 8)}-${Date.now().toString(36)}`;
        const job: NativeEnsureJob = {
          id,
          worktreePath: input.worktreePath,
          simulatorUdid: input.simulatorUdid,
          mode: input.mode,
          status: "running",
          startedAt: new Date().toISOString(),
        };
        nativeEnsureJobs.set(id, job);
        const installation = project.framework === "one"
          ? oneInstallations.ensure(job, requestIdentity(request), (options) =>
              ensureOneApp(project, job.worktreePath, job.simulatorUdid, job.mode, options),
            )
          : ensureNativeShell(project, job.worktreePath, job.simulatorUdid, job.mode, { force: input.force === true });
        invalidateStatus();
        void installation.then(
          (result) => {
            job.status = "complete";
            job.result = result;
            invalidateStatus();
          },
          (error) => {
            job.status = "failed";
            job.error = error instanceof Error ? error.message : String(error);
          },
        );
        return json({ job }, { status: 202 });
      }
      const nativeJobMatch = url.pathname.match(/^\/api\/v1\/native-builds\/jobs\/([^/]+)$/);
      if (request.method === "GET" && nativeJobMatch) {
        const job = nativeEnsureJobs.get(nativeJobMatch[1]);
        if (!job) return errorResponse("Unknown native build job", 404);
        return json({ job });
      }
      const launchJobMatch = url.pathname.match(/^\/api\/v1\/lanes\/launch-jobs\/([^/]+)$/);
      if (request.method === "GET" && launchJobMatch) {
        const job = laneLaunchJobs.get(launchJobMatch[1]);
        if (!job) return errorResponse("Unknown lane launch job", 404);
        return json({ job });
      }
      if (request.method === "GET" && url.pathname === "/api/v1/simulator-creation-options") {
        return json(await getSimulatorCreationOptions());
      }
      if (request.method === "POST" && url.pathname === "/api/v1/simulators") {
        if (!requestFromDashboard(request)) {
          return errorResponse("Only the dashboard creates simulators; lanes use the configured pool", 403);
        }
        const input = await body(request);
        if (
          typeof input.name !== "string" ||
          input.name.trim().length === 0 ||
          input.name.length > 80 ||
          typeof input.deviceTypeIdentifier !== "string" ||
          !input.deviceTypeIdentifier.startsWith("com.apple.CoreSimulator.SimDeviceType.") ||
          typeof input.runtimeIdentifier !== "string" ||
          !input.runtimeIdentifier.startsWith("com.apple.CoreSimulator.SimRuntime.")
        ) {
          return errorResponse(
            "name, a CoreSimulator deviceTypeIdentifier, and a CoreSimulator runtimeIdentifier are required",
          );
        }
        const udid = await createSimulator(
          input.name.trim(),
          input.deviceTypeIdentifier,
          input.runtimeIdentifier,
        );
        invalidateStatus();
        return json(
          { simulator: { udid, name: input.name.trim(), state: "Shutdown" } },
          { status: 201 },
        );
      }
      if (request.method === "GET" && url.pathname === "/api/v1/agents") {
        return json(await agentsPayload());
      }
      const claimMatch = url.pathname.match(/^\/api\/v1\/devices\/([^/]+)\/claim$/);
      if (claimMatch && (request.method === "POST" || request.method === "DELETE")) {
        const deviceId = decodeURIComponent(claimMatch[1]);
        const input = request.method === "POST" ? await body(request) : {};
        const agent =
          (typeof input.agent === "string" && input.agent) || request.headers.get(AGENT_HEADER);
        const sessionId =
          (typeof input.sessionId === "string" && input.sessionId) ||
          request.headers.get(SESSION_HEADER);
        if (!agent || !sessionId) {
          return errorResponse(
            `agent and sessionId are required (body or ${AGENT_HEADER}/${SESSION_HEADER} headers)`,
          );
        }
        const platform = devicePlatformFor(deviceId, input.platform);
        invalidateStatus();
        if (request.method === "DELETE") {
          return json({ released: releaseAttachment(deviceId, agent, sessionId), deviceId });
        }
        const attachment = await serializeSessionMutation(async () => {
          assertDeviceFree(deviceId, { agent, sessionId });
          return recordAttachment({
            deviceId,
            platform,
            agent,
            sessionId,
            source: "claim",
            note: typeof input.note === "string" ? input.note.slice(0, 200) : undefined,
          });
        });
        return json({ attachment }, { status: 201 });
      }
      const emulatorJobMatch = url.pathname.match(/^\/api\/v1\/emulators\/jobs\/([^/]+)$/);
      if (request.method === "GET" && emulatorJobMatch) {
        const job = emulatorActionJobs.get(emulatorJobMatch[1]);
        if (!job) return errorResponse("Unknown emulator action job", 404);
        return json({ job });
      }
      const emulatorMatch = url.pathname.match(
        /^\/api\/v1\/emulators\/([^/]+)\/(boot|slim|restore|shutdown|tune|screenshot|definition|ui|input)$/,
      );
      if (emulatorMatch) {
        const avd = decodeURIComponent(emulatorMatch[1]);
        if (!isAvdName(avd)) return errorResponse("Invalid AVD name");
        const operation = emulatorMatch[2];
        if (request.method === "GET" && operation === "screenshot") {
          assertCallerMayWatch(request, avd);
          return new Response(new Blob([(await emulatorScreenshot(avd)) as Uint8Array<ArrayBuffer>]), {
            headers: { "content-type": "image/png", "cache-control": "no-store" },
          });
        }
        if (request.method === "GET" && operation === "definition") {
          return json(await emulatorDefinition(avd));
        }
        if (request.method === "GET" && operation === "ui") {
          const x = url.searchParams.get("x");
          const y = url.searchParams.get("y");
          if ((x === null) !== (y === null))
            return errorResponse("x and y must be supplied together");
          const point = x === null ? undefined : { x: Number(x), y: Number(y) };
          if (point && (!Number.isFinite(point.x) || !Number.isFinite(point.y))) {
            return errorResponse("x and y must be finite numbers");
          }
          assertCallerMayWatch(request, avd);
          recordTouch(request, avd, "android");
          return json({ tree: await describeEmulatorUi(avd, point) });
        }
        if (request.method === "POST" && operation === "input") {
          const input = parseAndroidInput(await body(request));
          assertCallerMayDrive(request, avd);
          recordTouch(request, avd, "android");
          await sendEmulatorInput(avd, input);
          return json({ ok: true, inputKind: input.kind, avd });
        }
        if (
          request.method === "POST" &&
          ["boot", "slim", "restore", "shutdown", "tune"].includes(operation)
        ) {
          const action = operation as EmulatorAction;
          let options: EmulatorActionOptions = {};
          if (request.headers.get("content-length") !== "0" && request.body) {
            const input = await body(request).catch(() => ({}) as Record<string, unknown>);
            options = {
              headless: typeof input.headless === "boolean" ? input.headless : undefined,
              cold: input.cold === true,
              stock: input.stock === true,
            };
          }
          assertCallerMayDrive(request, avd);
          recordTouch(request, avd, "android");
          const id = `emu-${action}-${avd.slice(0, 16)}-${Date.now().toString(36)}`;
          const job: EmulatorActionJob = {
            id,
            avd,
            action,
            status: "running",
            startedAt: new Date().toISOString(),
          };
          emulatorActionJobs.set(id, job);
          void runEmulatorAction(action, avd, options).then(
            () => {
              job.status = "complete";
              job.result = { ok: true, action, avd };
            },
            (error) => {
              job.status = "failed";
              job.error = error instanceof Error ? error.message : String(error);
            },
          );
          return json(
            { job, pollUrl: `/api/v1/emulators/jobs/${encodeURIComponent(id)}` },
            { status: 202 },
          );
        }
        return errorResponse("Method not allowed", 405);
      }
      if (request.method === "GET" && url.pathname === "/api/v1/lanes") {
        const sessions = loadState().sessions;
        const project = url.searchParams.has("worktreePath") ? projectForRequest(url) : undefined;
        const lanes = project ? sessions.filter((session) => session.projectRoot === project.root) : sessions;
        return json({ lanes: await listedSessions(lanes) });
      }
      const screenshotMatch = url.pathname.match(
        /^\/api(?:\/v1)?\/simulators\/([A-F0-9-]+)\/screenshot$/i,
      );
      if (request.method === "GET" && screenshotMatch) {
        assertCallerMayWatch(request, screenshotMatch[1]);
        return new Response(new Blob([(await screenshot(screenshotMatch[1])) as Uint8Array<ArrayBuffer>]), {
          headers: { "content-type": "image/jpeg", "cache-control": "no-store" },
        });
      }
      const uiMatch = url.pathname.match(/^\/api\/v1\/simulators\/([A-F0-9-]+)\/ui$/i);
      if (request.method === "GET" && uiMatch) {
        const x = url.searchParams.get("x");
        const y = url.searchParams.get("y");
        if ((x === null) !== (y === null)) {
          return errorResponse("x and y must be supplied together");
        }
        const point =
          x === null ? undefined : { x: Number.parseFloat(x), y: Number.parseFloat(y as string) };
        if (point && (!Number.isFinite(point.x) || !Number.isFinite(point.y))) {
          return errorResponse("x and y must be finite numbers");
        }
        assertCallerMayWatch(request, uiMatch[1]);
        recordTouch(request, uiMatch[1], "ios");
        return json({ tree: await describeSimulatorUi(uiMatch[1], point) });
      }
      const simulatorMatch = url.pathname.match(
        /^\/api(?:\/v1)?\/simulators\/([A-F0-9-]+)\/(boot|shutdown|open|slim|restore)$/i,
      );
      if (request.method === "POST" && simulatorMatch) {
        const simulatorUdid = simulatorMatch[1];
        let action = simulatorMatch[2].toLowerCase() as SimulatorAction;
        if (action === "boot" && request.body) {
          const input = await body(request).catch(() => ({}) as Record<string, unknown>);
          if (input.stock === true) action = "boot-stock";
        }
        assertCallerMayDrive(request, simulatorUdid);
        recordTouch(request, simulatorUdid, "ios");
        const id = `sim-${action}-${simulatorUdid.slice(0, 8)}-${Date.now().toString(36)}`;
        const job: SimulatorActionJob = {
          id,
          simulatorUdid,
          action,
          status: "running",
          startedAt: new Date().toISOString(),
        };
        simulatorActionJobs.set(id, job);
        void runSimulatorAction(action, simulatorUdid).then(
          () => {
            job.status = "complete";
            job.result = { ok: true, action, simulatorUdid };
          },
          (error) => {
            job.status = "failed";
            job.error = error instanceof Error ? error.message : String(error);
          },
        );
        return json(
          { job, pollUrl: `/api/v1/simulators/jobs/${encodeURIComponent(id)}` },
          { status: 202 },
        );
      }
      const simulatorJobMatch = url.pathname.match(/^\/api\/v1\/simulators\/jobs\/([^/]+)$/);
      if (request.method === "GET" && simulatorJobMatch) {
        const job = simulatorActionJobs.get(simulatorJobMatch[1]);
        if (!job) return errorResponse("Unknown simulator action job", 404);
        return json({ job });
      }
      const inputMatch = url.pathname.match(/^\/api\/v1\/simulators\/([A-F0-9-]+)\/input$/i);
      if (request.method === "POST" && inputMatch) {
        const input = parseSimulatorInput(await body(request));
        assertCallerMayDrive(request, inputMatch[1]);
        recordTouch(request, inputMatch[1], "ios");
        await sendSimulatorInput(inputMatch[1], input);
        return json({ ok: true, inputKind: input.kind, simulatorUdid: inputMatch[1] });
      }
      if (request.method === "POST" && url.pathname === "/api/v1/lanes/acquire") {
        const input = await body(request);
        const owner = requestIdentity(request);
        if (!owner) {
          return errorResponse(
            `Lanes are acquired by an agent session; send ${AGENT_HEADER} and ${SESSION_HEADER}`,
          );
        }
        const environment = input.environment ?? "development";
        if (
          typeof input.worktreePath !== "string" ||
          (input.platform !== "ios" && input.platform !== "android") ||
          !isAppEnvironment(environment) ||
          (input.deviceId !== undefined && typeof input.deviceId !== "string") ||
          (input.stock !== undefined && typeof input.stock !== "boolean") ||
          (input.tablet !== undefined && typeof input.tablet !== "boolean")
        ) {
          return errorResponse("worktreePath and platform=ios|android are required");
        }
        let metroEnv: MetroEnv;
        try {
          metroEnv = validateMetroEnv(input.env);
          if (projects.forWorktree(input.worktreePath).framework === "one" && Object.keys(metroEnv).length) {
            return errorResponse("One lanes embed the app and cannot use Metro --env variables");
          }
        } catch (error) {
          return errorResponse(error);
        }
        await assertDiskFloor(input.worktreePath);
        const job = startLaneAcquireJob({
          worktreePath: input.worktreePath,
          platform: input.platform,
          environment,
          deviceId: input.deviceId,
          kind: laneKindFor({ stock: input.stock === true, tablet: input.tablet === true }),
          owner,
          metroEnv,
        });
        return json(
          { job, pollUrl: `/api/v1/lanes/acquire-jobs/${encodeURIComponent(job.id)}` },
          { status: 202 },
        );
      }
      const acquireJobMatch = url.pathname.match(/^\/api\/v1\/lanes\/acquire-jobs\/([^/]+)$/);
      if (request.method === "GET" && acquireJobMatch) {
        const job = laneAcquireJobs.get(decodeURIComponent(acquireJobMatch[1]));
        if (!job) return errorResponse("Unknown lane acquire job", 404);
        return json({ job });
      }
      if (
        request.method === "POST" &&
        (url.pathname === "/api/sessions" || url.pathname === "/api/v1/lanes")
      ) {
        return await serializeSessionMutation(() => startSession(request));
      }
      const sessionMatch = url.pathname.match(
        /^\/api\/(?:sessions|v1\/lanes)\/([^/]+)\/(stop|launch|open-url)$/,
      );
      if (request.method === "POST" && sessionMatch) {
        if (sessionMatch[2] === "stop") {
          return await stopSession(sessionMatch[1], requestIdentity(request), requestFromDashboard(request));
        }
        if (sessionMatch[2] === "launch") {
          const session = loadState().sessions.find(
            (candidate) => candidate.id === sessionMatch[1],
          );
          if (!session) return missingLaneResponse(sessionMatch[1]);
          recordTouch(request, session.simulatorUdid, sessionPlatform(session));
          if (session.mode === "release") {
            const job = startLaneLaunchJob(session.id);
            return json(
              { job, pollUrl: `/api/v1/lanes/launch-jobs/${encodeURIComponent(job.id)}` },
              { status: 202 },
            );
          }
          return await launchSession(session.id);
        }
        const session = loadState().sessions.find((candidate) => candidate.id === sessionMatch[1]);
        if (!session) return missingLaneResponse(sessionMatch[1]);
        const target = laneDeepLink(session, await body(request));
        recordTouch(request, session.simulatorUdid, sessionPlatform(session));
        if (sessionPlatform(session) === "android") {
          await sendEmulatorInput(session.simulatorUdid, { kind: "open-url", url: target });
        } else {
          await sendSimulatorInput(session.simulatorUdid, { kind: "open-url", url: target });
        }
        return json({
          opened: target,
          laneId: session.id,
          environment: session.environment,
          mode: session.mode,
        });
      }
      const switchMatch = url.pathname.match(/^\/api\/v1\/lanes\/([^/]+)\/switch$/);
      if (request.method === "POST" && switchMatch) {
        const input = await body(request);
        if (typeof input.worktreePath !== "string") return errorResponse("worktreePath is required");
        const laneId = decodeURIComponent(switchMatch[1]);
        const switched = await switchLane(
          laneId,
          input.worktreePath,
          requestIdentity(request),
          requestFromDashboard(request),
        );
        recordTouch(request, switched.lane.simulatorUdid, sessionPlatform(switched.lane));
        return json(switched);
      }
      const bundleMatch = url.pathname.match(/^\/api\/v1\/lanes\/([^/]+)\/bundle$/);
      if (request.method === "GET" && bundleMatch) {
        const session = loadState().sessions.find((candidate) => candidate.id === bundleMatch[1]);
        if (!session) return missingLaneResponse(bundleMatch[1]);
        return json({ laneId: session.id, ...laneBundleStatus(session) });
      }
      const envMatch = url.pathname.match(/^\/api\/v1\/lanes\/([^/]+)\/env$/);
      if (request.method === "GET" && envMatch) {
        const laneId = decodeURIComponent(envMatch[1]);
        const session = loadState().sessions.find((candidate) => candidate.id === laneId);
        if (!session) return missingLaneResponse(laneId);
        if (!sessionIsActive(session)) return errorResponse(`Lane ${laneId} is not running`, 409);
        return json(await laneConnection(session));
      }
      const logMatch = url.pathname.match(/^\/api\/v1\/lanes\/([^/]+)\/log$/);
      if (request.method === "GET" && logMatch) {
        const session = loadState().sessions.find((candidate) => candidate.id === logMatch[1]);
        if (!session) return missingLaneResponse(logMatch[1]);
        if (session.port === null) return errorResponse("This lane has no Metro log", 409);
        const logText = fs.existsSync(session.logPath)
          ? fs.readFileSync(session.logPath, "utf8")
          : "";
        const maxCharacters = Math.min(
          Math.max(Number.parseInt(url.searchParams.get("maxCharacters") || "20000", 10), 1000),
          200000,
        );
        return new Response(logText.slice(-maxCharacters), {
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
        });
      }
      if (controlTarget) return await proxyBrowserControl(request, controlTarget);
      if (request.method === "GET") {
        const asset = staticDashboardFile(url.pathname);
        if (asset) return asset;
      }
      return errorResponse("Not found", 404);
    } catch (error) {
      if (error instanceof ProjectResolutionError) return errorResponse(error, 400);
      console.error(error);
      return errorResponse(error, error instanceof HttpError ? error.status : statusFromError(error));
    }
  },
  websocket: {
    open(socket) {
      if (socket.data.kind === "android") {
        const { avd } = socket.data;
        const viewer: StreamViewer = {
          send: (data) => void socket.send(data),
          close: (code, reason) => socket.close(code, reason),
        };
        socket.data.viewer = viewer;
        attachAndroidViewer(avd, viewer).catch((error: Error) => {
          socket.send(JSON.stringify({ type: "error", error: error.message }));
          socket.close(1011, error.message.slice(0, 120));
        });
        return;
      }
      const data = socket.data;
      const upstream = new WebSocket(data.upstreamUrl);
      upstream.binaryType = "arraybuffer";
      data.upstream = upstream;
      upstream.onopen = () => {
        for (const message of data.pending.splice(0)) upstream.send(message);
      };
      upstream.onmessage = (event) => socket.send(event.data as string | ArrayBuffer);
      upstream.onclose = () => socket.close();
      upstream.onerror = () => socket.close(1011, "Browser-control upstream failed");
    },
    message(socket, message) {
      if (socket.data.kind === "android") {
        if (typeof message === "string") handleAndroidViewerMessage(socket.data.avd, message);
        return;
      }
      const value = typeof message === "string" ? message : new Uint8Array(message);
      if (socket.data.upstream?.readyState === WebSocket.OPEN) {
        socket.data.upstream.send(value);
      } else {
        socket.data.pending.push(value);
      }
    },
    close(socket) {
      if (socket.data.kind === "android") {
        if (socket.data.viewer) detachAndroidViewer(socket.data.avd, socket.data.viewer);
        return;
      }
      socket.data.upstream?.close();
    },
  },
});

console.log(`${PROJECT_CONFIG.projectName} Sim Fleet: http://${server.hostname}:${server.port}`);
console.log(`Simulator transport: ${browserControl.url}`);
console.log(`Repository: ${repoRoot}`);
console.log(`State: ${FLEET_CONFIG.stateDirectory}`);

for (const project of FLEET_CONFIG.managesUnbootedDevices ? projects.all() : []) {
  const source = {
    directory: legacyStateDirectory(project),
    projectRoot: project.root,
    projectName: project.name,
  };
  const outcome = migrateLegacyStateDirectory(FLEET_CONFIG.stateDirectory, source);
  if (outcome.status === "migrated") {
    console.log(`Merged state from ${source.directory}: ${outcome.sessions.length} live lanes`);
  }
}

/**
 * Auto-slim: every device is slim unless someone explicitly opted it out.
 * Android slims live, so any running unslimmed emulator is slimmed. iOS
 * slimming reboots the simulator, so only fresh boots (for example from Xcode
 * or argent) are slimmed automatically; long-running ones are reported as
 * needing a reboot rather than being interrupted mid-test.
 */
type AutoSlimEntry = {
  deviceId: string;
  platform: DevicePlatform;
  status: "slimming" | "needs-reboot" | "opted-out" | "unavailable" | "backoff";
  reason: string;
};
const autoSlimEnabled =
  FLEET_CONFIG.managesUnbootedDevices &&
  process.env.SIM_FLEET_AUTO_SLIM !== "0" &&
  PROJECT_CONFIG.autoSlim !== false;
const IOS_FRESH_BOOT_SECONDS = 240;
const AUTO_SLIM_RETRY_MS = 10 * 60 * 1000;
const autoSlimAttempts = new Map<string, number>();
let autoSlimReport: AutoSlimEntry[] = [];
let autoSlimRunning = false;

function autoSlimLaunch(
  deviceId: string,
  platform: DevicePlatform,
  start: () => Promise<void>
): AutoSlimEntry["status"] {
  const last = autoSlimAttempts.get(deviceId);
  if (last && Date.now() - last < AUTO_SLIM_RETRY_MS) return "backoff";
  autoSlimAttempts.set(deviceId, Date.now());
  console.info(
    `${new Date().toISOString()} [sim-fleet] auto-slim`,
    JSON.stringify({ event: "started", deviceId, platform })
  );
  void start().then(
    () => autoSlimAttempts.delete(deviceId),
    (error) =>
      console.error(
        `${new Date().toISOString()} [sim-fleet] auto-slim`,
        JSON.stringify({ event: "failed", deviceId, platform, error: String(error) })
      )
  );
  return "slimming";
}

async function autoSlimTick(): Promise<void> {
  if (autoSlimRunning) return;
  autoSlimRunning = true;
  try {
    const processes = await getProcesses();
    const [simulators, simSlim, emulators, toolchain] = await Promise.all([
      getSimulators(processes),
      getSimSlimInventory(),
      getEmulators(processes).catch(() => []),
      getAndroidToolchain(),
    ]);
    const stockKeepers: StockKeepers = {
      stockPoolNames: stockPoolMembers(fleetPools()),
      stockLaneDeviceIds: devicesHeldByStockLanes(loadState().sessions),
      optedOutDeviceIds: new Set(slimOptOuts().map((entry) => entry.deviceId)),
    };
    const report: AutoSlimEntry[] = [];

    for (const simulator of simulators) {
      if (simulator.state !== "Booted" || simulatorOperations.has(simulator.udid)) continue;
      const slim = simSlim.devices.find((device) => device.udid === simulator.udid);
      if (!simSlim.installed || simSlim.stale || !slim || (slim.managedDisabled || 0) > 0) continue;
      const entry = { deviceId: simulator.udid, platform: "ios" as const };
      const keptStockReason = stockKeepReason({ id: simulator.udid, name: simulator.name }, stockKeepers);
      if (keptStockReason) {
        report.push({ ...entry, status: "opted-out", reason: keptStockReason });
      } else if (simulator.uptimeSeconds !== null && simulator.uptimeSeconds <= IOS_FRESH_BOOT_SECONDS) {
        const status = autoSlimLaunch(simulator.udid, "ios", () =>
          runSimulatorAction("slim", simulator.udid)
        );
        report.push({ ...entry, status, reason: "booted without SimSlim" });
      } else {
        report.push({
          ...entry,
          status: "needs-reboot",
          reason: "running unslimmed; slimming reboots it, so it is not interrupted automatically",
        });
      }
    }

    for (const emulator of emulators) {
      if (emulator.state !== "Booted" || !emulator.avdSlim || emulator.avdSlim.slimmed) continue;
      if (emulatorOperations.has(emulator.avd)) continue;
      const entry = { deviceId: emulator.avd, platform: "android" as const };
      const keptStockReason = stockKeepReason({ id: emulator.avd, name: emulator.avd }, stockKeepers);
      if (keptStockReason) {
        report.push({ ...entry, status: "opted-out", reason: keptStockReason });
      } else if (!toolchain.avdslim.installed) {
        report.push({ ...entry, status: "unavailable", reason: "avdslim is not installed" });
      } else {
        const status = autoSlimLaunch(emulator.avd, "android", () =>
          runEmulatorAction("slim", emulator.avd, {})
        );
        report.push({ ...entry, status, reason: "running without avdslim" });
      }
    }
    autoSlimReport = report;
  } catch (error) {
    console.error("[sim-fleet] auto-slim tick failed", error);
  } finally {
    autoSlimRunning = false;
  }
}

if (autoSlimEnabled) {
  void autoSlimTick();
  setInterval(() => void autoSlimTick(), 15_000);
}

void reapOrphanedLanes();
setInterval(() => void reapOrphanedLanes(), 15_000);

// The menu-bar icon follows the server's lifetime; SIM_FLEET_TRAY=0 disables it.
if (process.platform === "darwin" && process.env.SIM_FLEET_TRAY !== "0") {
  try {
    const { startTray } = await import("./tray");
    startTray(`http://${server.hostname}:${server.port}/`, process.pid);
  } catch (error) {
    console.warn(`Menu-bar icon unavailable: ${error instanceof Error ? error.message : error}`);
  }
}

function stopOwnedBrowserControl() {
  if (browserControl.owned && browserControl.pid && isProcessRunning(browserControl.pid)) {
    process.kill(browserControl.pid, "SIGTERM");
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    stopOwnedBrowserControl();
    server.stop();
    process.exit(0);
  });
}
process.once("exit", stopOwnedBrowserControl);

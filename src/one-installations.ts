import type { AppEnvironment } from "./config";
import { sameAgent, type AgentIdentity } from "./identity";
import type { FleetSession } from "./state";

type Target = Pick<FleetSession, "worktreePath" | "simulatorUdid" | "mode">;
type Lane = Target & Pick<FleetSession, "id" | "environment" | "owner">;
type DeviceOperation = ReturnType<typeof Promise.withResolvers<void>>;
type BuildOptions = { environment: AppEnvironment; beforeInstall: () => void };

export class OneInstallations {
  private readonly installed = new Map<string, string>();
  private readonly building = new Set<string>();
  private readonly preparing = new Map<string, DeviceOperation>();
  private readonly installing = new Map<string, DeviceOperation>();
  private readonly stopping = new Set<string>();

  constructor(private readonly lanes: () => Lane[]) {}

  beginPreparation(lane: Lane): void {
    this.preparing.set(lane.id, Promise.withResolvers<void>());
  }

  finishPreparation(lane: Lane): void {
    this.preparing.get(lane.id)?.resolve();
    this.preparing.delete(lane.id);
  }

  async stop<T>(lane: Lane, release: () => Promise<T>): Promise<T> {
    this.stopping.add(lane.id);
    try {
      await (this.preparing.get(lane.id) ?? this.installing.get(lane.id))?.promise;
      return await release();
    } finally {
      this.stopping.delete(lane.id);
    }
  }

  ready(lane: Lane): boolean {
    return !this.stopping.has(lane.id) && this.installed.get(lane.simulatorUdid) === lane.id;
  }

  async ensure<T>(
    target: Target,
    caller: AgentIdentity | null,
    build: (options: BuildOptions) => Promise<T>,
  ): Promise<T> {
    const { simulatorUdid, worktreePath, mode } = target;
    const lane = this.lanes().find((candidate) => candidate.simulatorUdid === simulatorUdid);
    if (!lane || lane.worktreePath !== worktreePath || lane.mode !== mode) {
      throw new Error("One requires a matching iOS lane for this worktree, simulator and build mode");
    }
    if (lane.owner && (!caller || !sameAgent(lane.owner, caller))) {
      throw new Error("Only the lane owner can install a One app");
    }
    if (this.preparing.has(lane.id)) throw new Error("The One lane is still preparing its device");
    if (this.stopping.has(lane.id)) throw new Error("The One lane is stopping");
    if (this.building.has(simulatorUdid)) {
      throw new Error("A One build is already running for this simulator");
    }
    const beforeInstall = () => {
      if (this.stopping.has(lane.id) || !this.lanes().some((candidate) => candidate.id === lane.id)) {
        throw new Error("The One lane ended during the build");
      }
      this.installing.set(lane.id, Promise.withResolvers<void>());
    };
    this.installed.delete(simulatorUdid);
    this.building.add(simulatorUdid);
    try {
      const installation = await build({ environment: lane.environment, beforeInstall });
      if (!this.stopping.has(lane.id)) this.installed.set(simulatorUdid, lane.id);
      return installation;
    } finally {
      this.installing.get(lane.id)?.resolve();
      this.installing.delete(lane.id);
      this.building.delete(simulatorUdid);
    }
  }
}

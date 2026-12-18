import type { AppEnvironment } from "./config";
import { sameAgent, type AgentIdentity } from "./identity";
import type { FleetSession } from "./state";

type Target = Pick<FleetSession, "worktreePath" | "simulatorUdid" | "mode">;
type Lane = Target & Pick<FleetSession, "id" | "environment" | "owner">;
type BuildOptions = { environment: AppEnvironment; beforeInstall: () => void };

export class OneInstallations {
  private readonly installed = new Map<string, string>();
  private readonly building = new Set<string>();

  constructor(private readonly lanes: () => Lane[]) {}

  ready(lane: Lane): boolean {
    return this.installed.get(lane.simulatorUdid) === lane.id;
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
    if (this.building.has(simulatorUdid)) {
      throw new Error("A One build is already running for this simulator");
    }
    const requireCurrentLane = () => {
      if (!this.lanes().some((candidate) => candidate.id === lane.id)) {
        throw new Error("The One lane ended during the build");
      }
    };
    this.installed.delete(simulatorUdid);
    this.building.add(simulatorUdid);
    try {
      const installation = await build({ environment: lane.environment, beforeInstall: requireCurrentLane });
      requireCurrentLane();
      this.installed.set(simulatorUdid, lane.id);
      return installation;
    } finally {
      this.building.delete(simulatorUdid);
    }
  }
}

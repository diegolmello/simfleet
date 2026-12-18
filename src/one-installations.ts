import type { AppEnvironment } from "./config";
import { sameAgent, type AgentIdentity } from "./identity";
import type { FleetSession } from "./state";

type Target = Pick<FleetSession, "worktreePath" | "simulatorUdid" | "mode">;
type Lane = Target & Pick<FleetSession, "id" | "environment" | "owner">;
type BuildOptions = { environment: AppEnvironment; beforeInstall: () => void };
type Phase = "preparing" | "idle" | "building" | "installing" | "ready";
type LaneActivity = {
  phase: Phase;
  stopping: boolean;
  deviceBusy: ReturnType<typeof Promise.withResolvers<void>> | null;
};

export class OneInstallations {
  private readonly activities = new Map<string, LaneActivity>();

  constructor(private readonly lanes: () => Lane[]) {}

  beginPreparation(lane: Lane): void {
    this.activities.set(lane.id, { phase: "preparing", stopping: false, deviceBusy: Promise.withResolvers<void>() });
  }

  finishPreparation(lane: Lane): void {
    const activity = this.activities.get(lane.id);
    if (activity?.phase === "preparing") this.releaseDevice(activity, "idle");
  }

  async stop<T>(lane: Lane, release: () => Promise<T>): Promise<T> {
    const activity = this.activityFor(lane);
    activity.stopping = true;
    await activity.deviceBusy?.promise;
    try {
      return await release();
    } finally {
      if (this.activities.get(lane.id) === activity) this.activities.delete(lane.id);
    }
  }

  stopping(lane: Lane): boolean {
    return this.activities.get(lane.id)?.stopping ?? false;
  }

  ready(lane: Lane): boolean {
    const activity = this.activities.get(lane.id);
    return activity?.phase === "ready" && !activity.stopping;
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
    const activity = this.activityFor(lane);
    if (activity.stopping) throw new Error("The One lane is stopping");
    if (activity.phase === "preparing") throw new Error("The One lane is still preparing its device");
    if (activity.phase === "building" || activity.phase === "installing") {
      throw new Error("A One build is already running for this simulator");
    }
    const beforeInstall = () => {
      const current = this.activities.get(lane.id) === activity && !activity.stopping;
      if (!current || !this.lanes().some((candidate) => candidate.id === lane.id)) {
        throw new Error("The One lane ended during the build");
      }
      activity.phase = "installing";
      activity.deviceBusy = Promise.withResolvers<void>();
    };
    activity.phase = "building";
    let installedPhase: Phase = "idle";
    try {
      const installation = await build({ environment: lane.environment, beforeInstall });
      installedPhase = "ready";
      return installation;
    } finally {
      this.releaseDevice(activity, installedPhase);
    }
  }

  private activityFor(lane: Lane): LaneActivity {
    const existing = this.activities.get(lane.id);
    if (existing) return existing;
    const activity: LaneActivity = { phase: "idle", stopping: false, deviceBusy: null };
    this.activities.set(lane.id, activity);
    return activity;
  }

  private releaseDevice(activity: LaneActivity, phase: Phase): void {
    activity.phase = phase;
    activity.deviceBusy?.resolve();
    activity.deviceBusy = null;
  }
}

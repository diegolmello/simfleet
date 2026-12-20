import { useId, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api } from "@/lib/api";
import type { Device } from "@/lib/devices";
import { fleet, refresh } from "@/lib/fleet-store";
import { shortPath } from "@/lib/format";
import { projectConfig, worktreeLabel } from "@/lib/projects";
import type { Status } from "@/lib/types";
import { ui } from "@/lib/ui-store";

export function StartLaneDialog() {
  const dialog = ui.use((state) => state.laneDialog);
  const status = fleet.use((state) => state.status);
  const devices = fleet.use((state) => state.devices);
  const close = () => ui.set({ laneDialog: { open: false } });

  return (
    <Dialog open={dialog.open} onOpenChange={(open) => (!open ? close() : undefined)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Start a lane</DialogTitle>
          <DialogDescription>Pair a worktree with a device.</DialogDescription>
        </DialogHeader>
        {/* The form mounts fresh on each open, so its defaults come from the current status. */}
        {status ? (
          <LaneForm status={status} devices={devices} initialDeviceId={dialog.deviceId} onClose={close} />
        ) : (
          <p className="text-sm text-muted-foreground">Waiting for the fleet server before a lane can be started.</p>
        )}
      </DialogContent>
    </Dialog>
  );
}

function LaneForm({
  status,
  devices,
  initialDeviceId,
  onClose,
}: {
  status: Status;
  devices: Device[];
  initialDeviceId?: string;
  onClose: () => void;
}) {
  const ids = { worktree: useId(), device: useId(), env: useId(), mode: useId(), hint: useId(), error: useId() };
  const laneByWorktree = useMemo(() => new Map(status.sessions.map((lane) => [lane.worktreePath, lane])), [status]);
  const worktrees = status.worktrees;

  const [worktree, setWorktree] = useState(() => {
    const android = devices.some((candidate) => candidate.id === initialDeviceId && candidate.platform === "android");
    const compatible = android
      ? worktrees.filter((candidate) => projectConfig(status, candidate.projectRoot).framework !== "one")
      : worktrees;
    return compatible.find((candidate) => !laneByWorktree.has(candidate.path))?.path ?? compatible[0]?.path ?? "";
  });
  const project = projectConfig(status, worktrees.find((candidate) => candidate.path === worktree)?.projectRoot);
  const environments = Object.keys(project.variants);
  const one = project.framework === "one";
  const availableDevices = one ? devices.filter((candidate) => candidate.platform === "ios") : devices;
  const [device, setDevice] = useState(() => availableDevices.find((candidate) => candidate.id === initialDeviceId)?.id ?? "");
  const [chosenEnvironment, setEnvironment] = useState("");
  const environment = environments.includes(chosenEnvironment) ? chosenEnvironment : environments[0] ?? "";
  const [mode, setMode] = useState<"debug" | "release">("debug");
  const usesMetro = !one && mode === "debug";
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const selectedDevice = availableDevices.find((candidate) => candidate.id === device) ?? null;
  const androidSelected = selectedDevice?.platform === "android";
  const variant = project.variants[environment]?.[mode];

  const chooseDevice = (id: string) => {
    setDevice(id);
    // Android lanes are debug-only; switch back rather than submit an invalid pair.
    if (devices.find((candidate) => candidate.id === id)?.platform === "android") setMode("debug");
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!worktree || !selectedDevice || !environment) {
      setError("Choose a worktree, a device and an environment.");
      return;
    }
    setSubmitting(true);
    try {
      await api.startLane({ worktreePath: worktree, simulatorUdid: device, environment, mode });
      toast.success(`Lane created for ${shortPath(worktree)}`);
      onClose();
      void refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const ios = devices.filter((candidate) => candidate.platform === "ios");
  const android = devices.filter((candidate) => candidate.platform === "android");
  const deviceLabel = (candidate: Device) =>
    `${candidate.name} · ${candidate.subtitle}${candidate.live ? "" : ` · ${candidate.state.toLowerCase()}`}${candidate.lane ? " · has lane" : ""}`;
  const triggerClass = "w-full *:data-[slot=select-value]:block *:data-[slot=select-value]:truncate";

  return (
    <form onSubmit={submit} className="min-w-0 space-y-3" aria-describedby={variant ? ids.hint : undefined}>
      <Field id={ids.worktree} label="Worktree">
        <Select value={worktree} onValueChange={setWorktree}>
          <SelectTrigger id={ids.worktree} className={triggerClass}>
            <SelectValue placeholder="Choose a worktree" />
          </SelectTrigger>
          <SelectContent>
            {worktrees.map((candidate) => (
              <SelectItem key={candidate.path} value={candidate.path}>
                <span className="font-mono">{worktreeLabel(status, candidate)}</span>
                <span className="text-muted-foreground">
                  {" "}· {shortPath(candidate.path)}
                  {laneByWorktree.has(candidate.path) ? " · has lane" : ""}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>

      <Field id={ids.device} label="Device">
        <Select value={selectedDevice?.id ?? ""} onValueChange={chooseDevice}>
          <SelectTrigger id={ids.device} className={triggerClass}>
            <SelectValue placeholder={one ? "Choose a simulator" : "Choose a simulator or emulator"} />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectLabel>iOS simulators</SelectLabel>
              {ios.map((candidate) => (
                <SelectItem key={candidate.id} value={candidate.id}>
                  {deviceLabel(candidate)}
                </SelectItem>
              ))}
            </SelectGroup>
            {!one && <SelectGroup>
              <SelectLabel>Android emulators</SelectLabel>
              {android.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">No AVDs installed</p> : null}
              {android.map((candidate) => (
                <SelectItem key={candidate.id} value={candidate.id}>
                  {deviceLabel(candidate)}
                </SelectItem>
              ))}
            </SelectGroup>}
          </SelectContent>
        </Select>
      </Field>

      <div className="grid grid-cols-2 gap-3">
        <Field id={ids.env} label="Environment">
          <Select value={environment} onValueChange={setEnvironment}>
            <SelectTrigger id={ids.env} className="w-full">
              <SelectValue placeholder="Environment" />
            </SelectTrigger>
            <SelectContent>
              {environments.map((name) => (
                <SelectItem key={name} value={name}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field id={ids.mode} label="Build">
          <Select value={mode} onValueChange={(value) => setMode(value as "debug" | "release")}>
            <SelectTrigger id={ids.mode} className="w-full" aria-describedby={androidSelected ? `${ids.mode}-why` : undefined}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="debug">debug</SelectItem>
              <SelectItem value="release" disabled={androidSelected}>
                release{androidSelected ? " (iOS only)" : ""}
              </SelectItem>
            </SelectContent>
          </Select>
          {androidSelected ? (
            <p id={`${ids.mode}-why`} className="text-[11px] text-muted-foreground">
              Android lanes run debug only; release bundles are not supported on emulators yet.
            </p>
          ) : null}
        </Field>
      </div>

      {variant ? (
        <p id={ids.hint} className="text-xs text-muted-foreground">
          {variant.appName} · <span className="font-mono">{variant.bundleId}</span>
          {usesMetro ? (
            <>
              {" "}· Metro ports{" "}
              <span className="tabular">
                {variant.portRange[0]}–{variant.portRange[1]}
              </span>
            </>
          ) : (
            " · embedded JS bundle, no Metro port"
          )}
        </p>
      ) : null}

      {error ? (
        <p id={ids.error} role="alert" className="rounded-lg bg-destructive/10 px-2.5 py-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <DialogFooter>
        <Button type="button" variant="outline" className="press" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" className="press" disabled={submitting}>
          {submitting ? "Starting…" : usesMetro ? "Start Metro" : "Create lane"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

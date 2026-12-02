import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FLEET_CONFIG } from "./config";
import { run } from "./system";

const GIGABYTE = 1024 ** 3;
const DIRECTORY_SIZE_TIMEOUT_MS = 20_000;
const DERIVED_DATA = path.join(os.homedir(), "Library", "Developer", "Xcode", "DerivedData");
const RECLAIMABLE_LOCATIONS = [
  { label: "Xcode DerivedData", path: DERIVED_DATA },
  { label: "Gradle caches", path: path.join(os.homedir(), ".gradle", "caches") },
];

export type VolumeProbe = { device: number; freeBytes: number };
export type LowVolume = { path: string; freeBytes: number };
export type ReclaimableLocation = { label: string; path: string; bytes: number | null };

function nearestExistingPath(target: string): string {
  let current = path.resolve(target);
  while (!fs.existsSync(current) && path.dirname(current) !== current) {
    current = path.dirname(current);
  }
  return current;
}

export function probeVolume(target: string): VolumeProbe {
  const existing = nearestExistingPath(target);
  const { bavail, bsize } = fs.statfsSync(existing);
  return { device: fs.statSync(existing).dev, freeBytes: bavail * bsize };
}

export function volumesBelowFloor(
  paths: string[],
  minFreeBytes: number,
  probe: (target: string) => VolumeProbe = probeVolume,
): LowVolume[] {
  const seenDevices = new Set<number>();
  const low: LowVolume[] = [];
  for (const target of paths) {
    const volume = probe(target);
    if (seenDevices.has(volume.device)) continue;
    seenDevices.add(volume.device);
    if (volume.freeBytes < minFreeBytes) low.push({ path: target, freeBytes: volume.freeBytes });
  }
  return low;
}

function gigabytes(bytes: number): string {
  return `${(bytes / GIGABYTE).toFixed(1)} GB`;
}

export function diskFloorMessage(
  low: LowVolume[],
  minFreeGb: number,
  reclaimable: ReclaimableLocation[],
): string {
  const volumes = low
    .map((volume) => `${gigabytes(volume.freeBytes)} free on the volume holding ${volume.path}`)
    .join("; ");
  const largest = reclaimable
    .filter((location) => location.bytes !== 0)
    .sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0))
    .map(
      (location) =>
        `${location.label} ${location.bytes === null ? "(size unknown)" : gigabytes(location.bytes)} at ${location.path}`,
    );
  return (
    `Not enough disk space: ${volumes}, below the ${minFreeGb} GB floor (SIM_FLEET_MIN_FREE_GB)` +
    (largest.length ? `; largest reclaimable: ${largest.join(", ")}` : "")
  );
}

async function directorySize(directory: string): Promise<number | null> {
  const result = await run("du", ["-sk", directory], { timeoutMs: DIRECTORY_SIZE_TIMEOUT_MS });
  const kilobytes = Number.parseInt(result.stdout, 10);
  return Number.isFinite(kilobytes) ? kilobytes * 1024 : null;
}

export async function assertDiskFloor(worktreePath: string): Promise<void> {
  const minFreeGb = FLEET_CONFIG.minFreeDiskGb;
  const buildAndMetroWritePaths = [worktreePath, os.tmpdir(), DERIVED_DATA, FLEET_CONFIG.stateDirectory];
  const low = volumesBelowFloor(buildAndMetroWritePaths, minFreeGb * GIGABYTE);
  if (!low.length) return;
  const reclaimable = await Promise.all(
    RECLAIMABLE_LOCATIONS.filter((location) => fs.existsSync(location.path)).map(
      async (location) => ({ ...location, bytes: await directorySize(location.path) }),
    ),
  );
  throw Object.assign(new Error(diskFloorMessage(low, minFreeGb, reclaimable)), { status: 507 });
}

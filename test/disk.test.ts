import { describe, expect, test } from "bun:test";
import { diskFloorMessage, probeVolume, volumesBelowFloor, type VolumeProbe } from "../src/disk";

const GIGABYTE = 1024 ** 3;

function probes(volumes: Record<string, VolumeProbe>) {
  return (target: string) => volumes[target];
}

describe("disk floor", () => {
  test("flags each low volume once, named by its first path", () => {
    const probe = probes({
      "/worktree": { device: 1, freeBytes: 9 * GIGABYTE },
      "/tmp": { device: 1, freeBytes: 9 * GIGABYTE },
      "/external": { device: 2, freeBytes: 200 * GIGABYTE },
    });
    expect(volumesBelowFloor(["/worktree", "/tmp", "/external"], 15 * GIGABYTE, probe)).toEqual([
      { path: "/worktree", freeBytes: 9 * GIGABYTE },
    ]);
  });

  test("passes when every volume keeps the floor free", () => {
    const probe = probes({ "/worktree": { device: 1, freeBytes: 15 * GIGABYTE } });
    expect(volumesBelowFloor(["/worktree"], 15 * GIGABYTE, probe)).toEqual([]);
  });

  test("a zero floor never refuses", () => {
    const probe = probes({ "/worktree": { device: 1, freeBytes: 0 } });
    expect(volumesBelowFloor(["/worktree"], 0, probe)).toEqual([]);
  });

  test("probes the nearest existing directory of a missing path", () => {
    expect(probeVolume("/tmp/simfleet-missing/nested/path").freeBytes).toBeGreaterThan(0);
  });

  test("names free space, the floor, and the largest reclaimable locations in one line", () => {
    const message = diskFloorMessage([{ path: "/worktree", freeBytes: 9.84 * GIGABYTE }], 15, [
      { label: "Gradle caches", path: "/home/.gradle/caches", bytes: 20 * GIGABYTE },
      { label: "Xcode DerivedData", path: "/home/DerivedData", bytes: 60.4 * GIGABYTE },
      { label: "Empty", path: "/empty", bytes: 0 },
    ]);
    expect(message).toBe(
      "Not enough disk space: 9.8 GB free on the volume holding /worktree, below the 15 GB floor (SIM_FLEET_MIN_FREE_GB); largest reclaimable: Xcode DerivedData 60.4 GB at /home/DerivedData, Gradle caches 20.0 GB at /home/.gradle/caches",
    );
    expect(message).not.toContain("\n");
  });
});

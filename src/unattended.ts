import type { ProjectConfigFile } from "./config";
import { type LaneDeviceCandidate, poolKindOf } from "./lanes";
import type { DevicePlatform, FleetBoot } from "./state";

type LanesConfig = NonNullable<ProjectConfigFile["lanes"]>;

export type ReapableDevice = { deviceId: string; platform: DevicePlatform };

export type PlatformDevice = LaneDeviceCandidate & { platform: DevicePlatform };

const REAPABLE_STATES = new Set(["Booted", "Offline"]);

export function reapableDevices(
  fleetBoots: FleetBoot[],
  devices: PlatformDevice[],
  lanes: LanesConfig | undefined,
): ReapableDevice[] {
  const reapable = new Map<string, ReapableDevice>(
    fleetBoots.map(({ deviceId, platform }) => [deviceId, { deviceId, platform }]),
  );
  for (const device of devices) {
    if (!REAPABLE_STATES.has(device.state) || poolKindOf(lanes, device.platform, device.name) === null) continue;
    if (!reapable.has(device.id)) reapable.set(device.id, { deviceId: device.id, platform: device.platform });
  }
  return [...reapable.values()];
}

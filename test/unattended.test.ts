import { describe, expect, test } from "bun:test";
import { reapableDevices } from "../src/unattended";

const lanes = {
  iosSimulators: ["iPhone 17 (simfleet 1)", "iPhone 17 (simfleet 2)"],
  iosStockSimulators: ["iPhone 17 (simfleet stock 1)"],
  androidAvds: ["Pixel_API_36_Play"],
};

describe("reapable devices", () => {
  test("include a booted pool simulator the fleet did not boot", () => {
    const devices = [
      { id: "UDID-2", name: "iPhone 17 (simfleet 2)", state: "Booted", platform: "ios" as const },
    ];
    expect(reapableDevices([], devices, lanes)).toEqual([{ deviceId: "UDID-2", platform: "ios" }]);
  });

  test("include booted devices from every pool kind on both platforms", () => {
    const devices = [
      { id: "UDID-S", name: "iPhone 17 (simfleet stock 1)", state: "Booted", platform: "ios" as const },
      { id: "Pixel_API_36_Play", name: "Pixel_API_36_Play", state: "Booted", platform: "android" as const },
    ];
    expect(reapableDevices([], devices, lanes)).toEqual([
      { deviceId: "UDID-S", platform: "ios" },
      { deviceId: "Pixel_API_36_Play", platform: "android" },
    ]);
  });

  test("include an offline pool emulator, which adb lists but cannot drive", () => {
    const devices = [
      { id: "Pixel_API_36_Play", name: "Pixel_API_36_Play", state: "Offline", platform: "android" as const },
    ];
    expect(reapableDevices([], devices, lanes)).toEqual([{ deviceId: "Pixel_API_36_Play", platform: "android" }]);
  });

  test("leave out booting pool emulators and offline emulators outside the pools", () => {
    const devices = [
      { id: "Pixel_API_36_Play", name: "Pixel_API_36_Play", state: "Booting", platform: "android" as const },
      { id: "Pixel_Other", name: "Pixel_Other", state: "Offline", platform: "android" as const },
    ];
    expect(reapableDevices([], devices, lanes)).toEqual([]);
  });

  test("leave out shut down pool devices and booted devices outside the pools", () => {
    const devices = [
      { id: "UDID-1", name: "iPhone 17 (simfleet 1)", state: "Shutdown", platform: "ios" as const },
      { id: "UDID-X", name: "iPhone 16 Pro", state: "Booted", platform: "ios" as const },
    ];
    expect(reapableDevices([], devices, lanes)).toEqual([]);
  });

  test("keep fleet boots outside the pools and list each device once", () => {
    const fleetBoots = [
      { deviceId: "UDID-X", platform: "ios" as const, bootedAt: "2026-12-01T13:05:34.958Z" },
      { deviceId: "UDID-2", platform: "ios" as const, bootedAt: "2026-12-01T13:05:34.958Z" },
    ];
    const devices = [
      { id: "UDID-2", name: "iPhone 17 (simfleet 2)", state: "Booted", platform: "ios" as const },
    ];
    expect(reapableDevices(fleetBoots, devices, lanes)).toEqual([
      { deviceId: "UDID-X", platform: "ios" },
      { deviceId: "UDID-2", platform: "ios" },
    ]);
  });

  test("reap only fleet boots when no pools are configured", () => {
    const devices = [{ id: "UDID-2", name: "iPhone 17 (simfleet 2)", state: "Booted", platform: "ios" as const }];
    expect(reapableDevices([], devices, undefined)).toEqual([]);
  });
});

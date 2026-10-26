import { describe, expect, test } from "bun:test";
import {
  inAvdPool,
  iosLaneCandidates,
  newestIphoneSpec,
  nextCreatedAvdName,
  pickLaneDevice,
} from "../src/lanes";

const me = { agent: "claude", sessionId: "me" };
const other = { agent: "claude", sessionId: "other" };

function pick(
  devices: Array<{ id: string; state: string }>,
  holders: Record<string, Array<typeof me>> = {},
  lanes: string[] = [],
) {
  return pickLaneDevice(
    devices.map((device) => ({ ...device, name: device.id })),
    me,
    (deviceId) => holders[deviceId] || [],
    (deviceId) => lanes.includes(deviceId),
  )?.id;
}

describe("lane device selection", () => {
  test("never takes a booted device nobody claims", () => {
    expect(pick([{ id: "a", state: "Booted" }])).toBeUndefined();
  });

  test("takes a shut-down device nobody claims", () => {
    expect(pick([{ id: "a", state: "Booted" }, { id: "b", state: "Shutdown" }])).toBe("b");
  });

  test("skips devices another session claims", () => {
    expect(pick([{ id: "a", state: "Shutdown" }, { id: "b", state: "Shutdown" }], { a: [other] })).toBe(
      "b",
    );
  });

  test("prefers a booted device the caller already claims", () => {
    expect(pick([{ id: "a", state: "Shutdown" }, { id: "b", state: "Booted" }], { b: [me] })).toBe("b");
  });

  test("refuses a device the caller shares with another session", () => {
    expect(pick([{ id: "a", state: "Booted" }], { a: [me, other] })).toBeUndefined();
  });

  test("skips devices already in a lane", () => {
    expect(pick([{ id: "a", state: "Booted" }], { a: [me] }, ["a"])).toBeUndefined();
  });

  test("offers iPhones only, newest runtime first", () => {
    const ordered = iosLaneCandidates([
      { id: "1", name: "iPhone 16", state: "Shutdown", runtime: "iOS 18 6" },
      { id: "2", name: "iPad Pro", state: "Shutdown", runtime: "iOS 26 1" },
      { id: "3", name: "iPhone 17", state: "Shutdown", runtime: "iOS 26 1" },
      { id: "4", name: "iPhone 17", state: "Shutdown", runtime: "iOS 26 0" },
    ]);
    expect(ordered.map((device) => device.id)).toEqual(["3", "4", "1"]);
  });
});

describe("lane simulator creation", () => {
  test("uses the newest plain iPhone on the newest runtime that offers one", () => {
    const iphone = (name: string) => ({ identifier: `type.${name}`, name, productFamily: "iPhone" });
    const spec = newestIphoneSpec([
      { identifier: "ios-26", platform: "iOS", version: "26.0.1", isAvailable: true, supportedDeviceTypes: [iphone("iPhone 17"), iphone("iPhone 17 Pro")] },
      { identifier: "ios-27", platform: "iOS", version: "27.0", isAvailable: true, supportedDeviceTypes: [iphone("iPhone 16"), iphone("iPhone 18"), iphone("iPhone 18 Pro")] },
      { identifier: "ios-27.1", platform: "iOS", version: "27.1", isAvailable: true, supportedDeviceTypes: [iphone("iPhone Duo")] },
      { identifier: "watch", platform: "watchOS", version: "30.0", isAvailable: true },
    ]);
    expect(spec).toEqual({ name: "iPhone 18", deviceTypeIdentifier: "type.iPhone 18", runtimeIdentifier: "ios-27" });
  });
});

describe("lane emulator pools", () => {
  test("hold their configured AVDs and the fleet's numbered copies of them", () => {
    const pool = ["Pixel_34"];
    expect(inAvdPool(pool, "Pixel_34")).toBe(true);
    expect(inAvdPool(pool, "Pixel_34_simfleet_2")).toBe(true);
    expect(inAvdPool(pool, "Pixel_34_Stock")).toBe(false);
    expect(inAvdPool(pool, "Pixel_34_simfleet_x")).toBe(false);
  });

  test("name a new copy with the first free number", () => {
    expect(nextCreatedAvdName("Pixel_34", ["Pixel_34", "Pixel_34_simfleet_1", "Pixel_34_simfleet_3"])).toBe(
      "Pixel_34_simfleet_2",
    );
  });
});

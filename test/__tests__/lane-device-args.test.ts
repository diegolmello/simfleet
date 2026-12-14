import { describe, expect, test } from "bun:test";
import { parseLaneDevice } from "../../src/lane-device-args";

describe("lane device arguments", () => {
  test("accepts supported operations for both platforms", () => {
    for (const platform of ["ios", "android"] as const) {
      for (const operation of [
        ["snapshot", "-i"],
        ["press", "@e22"],
        ["press", "@e22", "--settle"],
        ["press", "12", "24"],
        ["press", "12", "24", "--settle"],
        ["scroll", "down"],
        ["wait", "stable"],
        ["back"],
        ["screenshot", ".scratch/evidence.png"],
        ["screenshot", ".scratch/run-1/image.png"],
      ]) {
        expect(parseLaneDevice([platform, ...operation])).toEqual({ platform, operation });
      }
    }
  });

  test("rejects invalid platforms and malformed operations", () => {
    for (const args of [
      [],
      ["iphone", "back"],
      ["ios"],
      ["ios", "snapshot"],
      ["ios", "snapshot", "-i", "extra"],
      ["ios", "press"],
      ["ios", "press", "@"],
      ["ios", "press", "@name"],
      ["ios", "press", "-1", "2"],
      ["ios", "press", "", "2"],
      ["ios", "press", "0x1", "2"],
      ["ios", "press", "@e1", "--session", "other"],
      ["ios", "snapshot", "-i", "--config", "file"],
      ["ios", "screenshot", "image.png"],
      ["ios", "screenshot", ".scratch/../image.png"],
      ["ios", "screenshot", ".scratch/$(id).png"],
      ["ios", "press", "1"],
      ["ios", "press", "one", "2"],
      ["ios", "press", "1", "2", "--settle", "extra"],
      ["ios", "scroll", "up"],
      ["ios", "wait", "ready"],
      ["ios", "back", "extra"],
      ["ios", "screenshot", "evidence.jpg"],
      ["ios", "screenshot", "/tmp/evidence.png"],
      ["ios", "screenshot", "../evidence.png"],
      ["ios", "screenshot", "captures/../../evidence.png"],
      ["ios", "screenshot", "captures\\..\\evidence.png"],
    ]) {
      expect(() => parseLaneDevice(args)).toThrow();
    }
  });
});

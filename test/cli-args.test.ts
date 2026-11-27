import { describe, expect, test } from "bun:test";
import { UsageError, parseLaneEnvArgs, parseLaneSwitchArgs, parseLaneUpArgs } from "../src/cli-args";

describe("lane up arguments", () => {
  test("default to an iOS development lane", () => {
    expect(parseLaneUpArgs([])).toEqual({
      platform: "ios",
      environment: "development",
      stock: false,
      tablet: false,
      shellExport: false,
    });
  });

  test("take the device from --device anywhere on the line", () => {
    expect(parseLaneUpArgs(["--device", "UDID-1", "ios"])).toMatchObject({
      platform: "ios",
      environment: "development",
      deviceId: "UDID-1",
    });
    expect(parseLaneUpArgs(["android", "--stock", "--device", "Pixel_API_36_Play_Stock"])).toMatchObject(
      { platform: "android", deviceId: "Pixel_API_36_Play_Stock", stock: true },
    );
  });

  test("still accept the positional device, with an empty environment meaning the default", () => {
    expect(parseLaneUpArgs(["ios", "", "UDID-1"])).toMatchObject({
      environment: "development",
      deviceId: "UDID-1",
    });
    expect(parseLaneUpArgs(["android", "staging", "--wait", "0"])).toMatchObject({
      environment: "staging",
      waitSeconds: 0,
    });
  });

  test("switch to a shell export line with --export anywhere on the line", () => {
    expect(parseLaneUpArgs(["--export", "android", "staging"])).toMatchObject({
      platform: "android",
      environment: "staging",
      shellExport: true,
    });
  });

  test("reject a missing flag value, a bad platform and two different devices", () => {
    expect(() => parseLaneUpArgs(["ios", "--device"])).toThrow(UsageError);
    expect(() => parseLaneUpArgs(["ios", "--wait", "soon"])).toThrow("--wait takes seconds");
    expect(() => parseLaneUpArgs(["iphone"])).toThrow("ios or android");
    expect(() => parseLaneUpArgs(["ios", "development", "A", "--device", "B"])).toThrow("differ");
  });
});

describe("lane switch arguments", () => {
  test("resolve the worktree against the current directory", () => {
    expect(parseLaneSwitchArgs(["lane-1", "../develop"], "/work/feature")).toEqual({
      laneId: "lane-1",
      worktreePath: "/work/develop",
    });
    expect(parseLaneSwitchArgs(["lane-1", "/work/develop/"], "/anywhere")).toEqual({
      laneId: "lane-1",
      worktreePath: "/work/develop",
    });
  });

  test("need exactly a lane id and a worktree", () => {
    expect(() => parseLaneSwitchArgs([], "/work")).toThrow(UsageError);
    expect(() => parseLaneSwitchArgs(["lane-1"], "/work")).toThrow("<laneId> <worktreePath>");
    expect(() => parseLaneSwitchArgs(["lane-1", "/a", "/b"], "/work")).toThrow(UsageError);
  });
});

describe("lane env arguments", () => {
  test("default to the current worktree and any platform", () => {
    expect(parseLaneEnvArgs([], "/work/feature")).toEqual({});
  });

  test("resolve --worktree against the current directory and take --platform", () => {
    expect(parseLaneEnvArgs(["--platform", "android", "--worktree", "../develop"], "/work/feature")).toEqual({
      worktreePath: "/work/develop",
      platform: "android",
    });
  });

  test("reject a bad platform, a missing value and stray arguments", () => {
    expect(() => parseLaneEnvArgs(["--platform", "iphone"], "/work")).toThrow("ios or android");
    expect(() => parseLaneEnvArgs(["--worktree"], "/work")).toThrow(UsageError);
    expect(() => parseLaneEnvArgs(["ios"], "/work")).toThrow("does not take ios");
  });
});

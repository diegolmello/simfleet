import { describe, expect, test } from "bun:test";
import {
  UsageError,
  isHelpRequest,
  parseLaneEnvArgs,
  parseLaneSwitchArgs,
  parseLaneTargetArgs,
  parseLaneUpArgs,
  parseNativeEnsureArgs,
  usageFor,
} from "../src/cli-args";

describe("lane up arguments", () => {
  test("default to an iOS development lane", () => {
    expect(parseLaneUpArgs([])).toEqual({
      platform: "ios",
      environment: "development",
      stock: false,
      tablet: false,
      shellExport: false,
      metroEnv: {},
    });
  });

  test("collect repeated --env pairs for the lane's Metro without taking them as positionals", () => {
    expect(
      parseLaneUpArgs(["ios", "--env", "RUNNING_E2E_TESTS=true", "staging", "--env", "A=1"]),
    ).toMatchObject({
      platform: "ios",
      environment: "staging",
      metroEnv: { RUNNING_E2E_TESTS: "true", A: "1" },
    });
  });

  test("refuse --env without a value or with an invalid pair", () => {
    expect(() => parseLaneUpArgs(["--env"])).toThrow(UsageError);
    expect(() => parseLaneUpArgs(["--env", "--stock"])).toThrow("--env needs a value");
    expect(() => parseLaneUpArgs(["--env", "RUNNING_E2E_TESTS"])).toThrow(UsageError);
    expect(() => parseLaneUpArgs(["--env", "BAD-NAME=1"])).toThrow("not an environment variable name");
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

describe("help requests", () => {
  test("count --help or -h after any subcommand", () => {
    expect(isHelpRequest(["lane", "log", "--help"])).toBe(true);
    expect(isHelpRequest(["lane", "up", "-h"])).toBe(true);
    expect(isHelpRequest(["--help"])).toBe(true);
    expect(isHelpRequest(["help"])).toBe(true);
  });

  test("leave typed text and ordinary commands alone", () => {
    expect(isHelpRequest(["sim", "type", "UDID-1", "--help"])).toBe(false);
    expect(isHelpRequest(["lane", "launch", "lane-1", "--wait"])).toBe(false);
  });
});

describe("usage for a domain", () => {
  const usageText = [
    "Usage:",
    "  simfleet status | ports | agents",
    "  simfleet lane up [ios|android]",
    "                                      lease a device",
    "  simfleet lane log [laneId]",
    "  simfleet sim list",
  ].join("\n");

  test("keep only that domain's entries with their continuation lines", () => {
    expect(usageFor(usageText, "lane")).toBe(
      ["Usage:", "  simfleet lane up [ios|android]", "                                      lease a device", "  simfleet lane log [laneId]"].join("\n"),
    );
  });

  test("fall back to the full text for the top-level help or an unknown domain", () => {
    expect(usageFor(usageText, "--help")).toBe(usageText);
    expect(usageFor(usageText, "nope")).toBe(usageText);
  });
});

describe("lane target arguments", () => {
  test("leave the lane id out when only flags are given, so the worktree's lane is used", () => {
    expect(parseLaneTargetArgs("launch", ["--wait"])).toEqual({ wait: true });
    expect(parseLaneTargetArgs("log", ["--platform", "android"])).toEqual({ wait: false, platform: "android" });
  });

  test("take the lane id and options in any order", () => {
    expect(parseLaneTargetArgs("launch", ["--timeout", "90", "lane-1", "--wait"])).toEqual({
      laneId: "lane-1",
      wait: true,
      timeoutSeconds: 90,
    });
  });

  test("refuse flags the command does not take instead of reading them as a lane id", () => {
    expect(() => parseLaneTargetArgs("wait", ["--wait"])).toThrow(new UsageError("lane wait does not take --wait"));
    expect(() => parseLaneTargetArgs("down", ["--help-me"])).toThrow(UsageError);
  });

  test("refuse an empty lane id and a second positional", () => {
    expect(() => parseLaneTargetArgs("launch", ["", "--wait"])).toThrow(
      new UsageError("lane launch got an empty lane id"),
    );
    expect(() => parseLaneTargetArgs("log", ["lane-1", "lane-2"])).toThrow(UsageError);
  });

  test("refuse a timeout that is not seconds", () => {
    expect(() => parseLaneTargetArgs("wait", ["--timeout", "soon"])).toThrow(
      new UsageError("--timeout takes seconds, got soon"),
    );
  });

  test("read a lone open-url argument as the url and two as lane id and url", () => {
    expect(parseLaneTargetArgs("open-url", ["/room/general"])).toEqual({ wait: false, url: "/room/general" });
    expect(parseLaneTargetArgs("open-url", ["lane-1", "/room/general"])).toMatchObject({
      laneId: "lane-1",
      url: "/room/general",
    });
    expect(() => parseLaneTargetArgs("open-url", [])).toThrow(new UsageError("lane open-url needs a url or path"));
  });
});

describe("native ensure arguments", () => {
  test("take the worktree, device and mode, without forcing by default", () => {
    expect(parseNativeEnsureArgs(["/work/feature", "UDID-1", "debug"])).toEqual({
      worktreePath: "/work/feature",
      deviceId: "UDID-1",
      mode: "debug",
      force: false,
    });
  });

  test("take --force anywhere on the line", () => {
    for (const argumentList of [
      ["--force", "/work/feature", "UDID-1", "debug"],
      ["/work/feature", "--force", "UDID-1", "debug"],
      ["/work/feature", "UDID-1", "debug", "--force"],
    ]) {
      expect(parseNativeEnsureArgs(argumentList)).toEqual({
        worktreePath: "/work/feature",
        deviceId: "UDID-1",
        mode: "debug",
        force: true,
      });
    }
  });

  test("reject a missing argument, a bad mode, an unknown flag and extra arguments", () => {
    expect(() => parseNativeEnsureArgs(["/work/feature", "UDID-1"])).toThrow(UsageError);
    expect(() => parseNativeEnsureArgs(["/work/feature", "UDID-1", "profile"])).toThrow("debug or release");
    expect(() => parseNativeEnsureArgs(["/work/feature", "UDID-1", "debug", "--clean"])).toThrow(
      "does not take --clean",
    );
    expect(() => parseNativeEnsureArgs(["/work/feature", "UDID-1", "debug", "extra"])).toThrow(UsageError);
  });
});

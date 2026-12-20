import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  describeMetroEnv,
  metroTempDirectory,
  parseMetroEnvAssignments,
  sameMetroEnv,
  validateMetroEnv,
} from "../src/metro-env";
import { DEFAULT_PROJECT } from "../src/config";
import { startMetro } from "../src/system";
import type { FleetSession } from "../src/state";

describe("lane Metro env assignments", () => {
  test("collect repeated KEY=VALUE pairs, keeping = and spaces in values", () => {
    expect(parseMetroEnvAssignments(["RUNNING_E2E_TESTS=true", "QUERY=a=b c", "EMPTY="])).toEqual({
      RUNNING_E2E_TESTS: "true",
      QUERY: "a=b c",
      EMPTY: "",
    });
  });

  test("accept the same pair given twice", () => {
    expect(parseMetroEnvAssignments(["A=1", "A=1"])).toEqual({ A: "1" });
  });

  test("refuse a pair without =, an invalid name, or one name with two values", () => {
    expect(() => parseMetroEnvAssignments(["RUNNING_E2E_TESTS"])).toThrow("KEY=VALUE");
    expect(() => parseMetroEnvAssignments(["1ABC=x"])).toThrow("not an environment variable name");
    expect(() => parseMetroEnvAssignments(["MY-VAR=x"])).toThrow("not an environment variable name");
    expect(() => parseMetroEnvAssignments(["=x"])).toThrow("not an environment variable name");
    expect(() => parseMetroEnvAssignments(["A=1", "A=2"])).toThrow("twice");
  });

  test("refuse variables simfleet sets for Metro itself", () => {
    for (const name of ["TMPDIR", "METRO_PORT", "NODE_OPTIONS", "NODE_ENV"]) {
      expect(() => parseMetroEnvAssignments([`${name}=x`])).toThrow("cannot override");
    }
  });

  test("refuse a newline in a value", () => {
    expect(() => parseMetroEnvAssignments(["A=one\ntwo"])).toThrow("newline");
  });
});

describe("lane Metro env from the API", () => {
  test("default to no variables", () => {
    expect(validateMetroEnv(undefined)).toEqual({});
  });

  test("refuse anything but an object of string values with valid names", () => {
    expect(() => validateMetroEnv(["A=1"])).toThrow("object");
    expect(() => validateMetroEnv("A=1")).toThrow("object");
    expect(() => validateMetroEnv({ A: 1 })).toThrow("must be a string");
    expect(() => validateMetroEnv({ "bad name": "x" })).toThrow("not an environment variable name");
    expect(() => validateMetroEnv({ TMPDIR: "/tmp" })).toThrow("cannot override");
  });
});

describe("lane Metro cache separation", () => {
  test("give one temp directory to equal envs in any order and another to different envs", () => {
    const e2e = metroTempDirectory({ RUNNING_E2E_TESTS: "true", A: "1" }, "/base");
    expect(metroTempDirectory({ A: "1", RUNNING_E2E_TESTS: "true" }, "/base")).toBe(e2e);
    expect(metroTempDirectory({}, "/base")).not.toBe(e2e);
    expect(metroTempDirectory({ RUNNING_E2E_TESTS: "false", A: "1" }, "/base")).not.toBe(e2e);
    expect(path.dirname(e2e)).toBe("/base/simfleet-metro");
  });

  test("treat a lane without env like one with an empty env", () => {
    expect(sameMetroEnv(undefined, {})).toBe(true);
    expect(sameMetroEnv({}, { RUNNING_E2E_TESTS: "true" })).toBe(false);
  });

  test("describe the env for lane output", () => {
    expect(describeMetroEnv({ RUNNING_E2E_TESTS: "true", A: "1" })).toBe("RUNNING_E2E_TESTS=true A=1");
    expect(describeMetroEnv(undefined)).toBe("(none)");
  });
});

describe("starting a lane's Metro", () => {
  const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-metro-env-"));
  const envDump = path.join(worktreePath, "env.txt");
  const binDirectory = path.join(worktreePath, "node_modules", ".bin");
  fs.mkdirSync(binDirectory, { recursive: true });
  fs.writeFileSync(path.join(binDirectory, "expo"), `#!/bin/sh\nenv > "${envDump}.tmp"\nmv "${envDump}.tmp" "${envDump}"\n`, {
    mode: 0o755,
  });
  afterAll(() => fs.rmSync(worktreePath, { recursive: true, force: true }));

  function session(metroEnv?: Record<string, string>): FleetSession & { port: number } {
    return {
      id: "lane-env-test",
      branch: "main",
      worktreePath,
      simulatorUdid: "UDID-1",
      environment: "development",
      mode: "debug",
      bundleId: "com.example.fixture.dev",
      port: 8123,
      metroPid: null,
      logPath: path.join(worktreePath, "metro.log"),
      startedAt: new Date().toISOString(),
      ...(metroEnv ? { metroEnv } : {}),
    };
  }

  async function spawnedEnv(metroEnv?: Record<string, string>): Promise<Record<string, string>> {
    fs.rmSync(envDump, { force: true });
    startMetro(session(metroEnv), DEFAULT_PROJECT);
    for (let attempt = 0; attempt < 100 && !fs.existsSync(envDump); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return Object.fromEntries(
      fs
        .readFileSync(envDump, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
  }

  test("adds the lane's variables over the project env and keeps a cache per lane env", async () => {
    const e2e = await spawnedEnv({ RUNNING_E2E_TESTS: "true", APP_VARIANT: "e2e" });
    expect(e2e.RUNNING_E2E_TESTS).toBe("true");
    expect(e2e.APP_VARIANT).toBe("e2e");
    expect(e2e.APP_ENV).toBe("development");
    expect(e2e.METRO_PORT).toBe("8123");
    expect(e2e.TMPDIR).toBe(metroTempDirectory({ RUNNING_E2E_TESTS: "true", APP_VARIANT: "e2e" }));
    expect(fs.existsSync(e2e.TMPDIR)).toBe(true);

    const plain = await spawnedEnv();
    expect(plain.RUNNING_E2E_TESTS).toBeUndefined();
    expect(plain.APP_VARIANT).toBe("dev");
    expect(plain.TMPDIR).toBe(metroTempDirectory({}));
    expect(plain.TMPDIR).not.toBe(e2e.TMPDIR);
  });
});

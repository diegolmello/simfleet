import { expect, test } from "bun:test";
import { OneInstallations } from "../../src/one-installations";
import { worktreeLane } from "../../src/lane-env";

test("a debug lane without a Metro port stays addressable by worktree", () => {
  const lane = {
    id: "one",
    worktreePath: "/app",
    simulatorUdid: "sim",
    mode: "debug",
    port: null,
    processRunning: false,
  };
  expect(worktreeLane([lane], "/app")).toEqual(lane);
  expect(() => worktreeLane([{ ...lane, port: 8081 }], "/app")).toThrow("No lane");
});

const target = { worktreePath: "/app", simulatorUdid: "sim", mode: "debug" as const };
const owner = { agent: "codex", sessionId: "a" };
const lane = { ...target, id: "first", environment: "staging" as const, owner };

test("One only launches an installation made for the current lane", async () => {
  const installations = new OneInstallations(() => [lane]);
  expect(installations.ready(lane)).toBe(false);
  await installations.ensure(target, owner, async ({ environment, beforeInstall }) => {
    expect(environment).toBe("staging");
    beforeInstall();
  });
  expect(installations.ready(lane)).toBe(true);
  expect(installations.ready({ ...lane, id: "replacement" })).toBe(false);
  await expect(installations.ensure(target, owner, async () => {
    throw new Error("build failed");
  })).rejects.toThrow("build failed");
  expect(installations.ready(lane)).toBe(false);
});

test("One refuses a different worktree, mode, owner or replacement lane before installing", async () => {
  let current = lane;
  const installations = new OneInstallations(() => [current]);
  const build = async () => "built";
  await expect(installations.ensure({ ...target, worktreePath: "/other" }, owner, build)).rejects.toThrow("matching");
  await expect(installations.ensure({ ...target, mode: "release" }, owner, build)).rejects.toThrow("matching");
  await expect(installations.ensure(target, null, build)).rejects.toThrow("owner");
  await expect(installations.ensure(target, { ...owner, sessionId: "b" }, build)).rejects.toThrow("owner");
  await expect(installations.ensure(target, owner, async ({ beforeInstall }) => {
    current = { ...lane, id: "second" };
    beforeInstall();
  })).rejects.toThrow("ended");
  expect(installations.ready(current)).toBe(false);
});

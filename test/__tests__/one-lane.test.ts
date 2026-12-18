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

test("a reservation cannot install until device preparation finishes", async () => {
  const installations = new OneInstallations(() => [lane]);
  installations.beginPreparation(lane);
  let builds = 0;
  const build = async () => ++builds;
  await expect(installations.ensure(target, owner, build)).rejects.toThrow("preparing");
  expect(builds).toBe(0);
  installations.finishPreparation(lane);
  await expect(installations.ensure(target, owner, build)).resolves.toBe(1);
});

test("teardown keeps the device reserved until an in-flight installation settles", async () => {
  const installations = new OneInstallations(() => [lane]);
  const install = Promise.withResolvers<void>();
  const events: string[] = [];
  const installing = installations.ensure(target, owner, async ({ beforeInstall }) => {
    beforeInstall();
    await install.promise;
    events.push("installed");
  });
  const stopping = installations.stop(lane, async () => {
    events.push("released");
  });
  await Promise.resolve();
  expect(events).toEqual([]);
  install.resolve();
  await Promise.all([installing, stopping]);
  expect(events).toEqual(["installed", "released"]);
  expect(installations.ready(lane)).toBe(false);
});

test("stopping a lane during a build prevents a late install", async () => {
  const installations = new OneInstallations(() => [lane]);
  const build = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const building = installations.ensure(target, owner, async ({ beforeInstall }) => {
    await build.promise;
    beforeInstall();
  });
  const stopping = installations.stop(lane, () => release.promise);
  build.resolve();
  await expect(building).rejects.toThrow("ended");
  release.resolve();
  await stopping;
});

test("failed installation releases a waiting stop without marking the lane ready", async () => {
  const installations = new OneInstallations(() => [lane]);
  const install = Promise.withResolvers<void>();
  const installing = installations.ensure(target, owner, async ({ beforeInstall }) => {
    beforeInstall();
    await install.promise;
  });
  const stopping = installations.stop(lane, async () => "released");
  install.reject(new Error("simctl failed"));
  await expect(installing).rejects.toThrow("simctl failed");
  await expect(stopping).resolves.toBe("released");
  expect(installations.ready(lane)).toBe(false);
});

test("a lane reports itself stopping while its stop waits on an install", async () => {
  const installations = new OneInstallations(() => [lane]);
  const install = Promise.withResolvers<void>();
  const installing = installations.ensure(target, owner, async ({ beforeInstall }) => {
    beforeInstall();
    await install.promise;
  });
  const stopping = installations.stop(lane, async () => undefined);
  expect(installations.stopping(lane)).toBe(true);
  install.resolve();
  await Promise.all([installing, stopping]);
  expect(installations.stopping(lane)).toBe(false);
});

test("a stop that arrives during preparation releases only after preparation finishes", async () => {
  const installations = new OneInstallations(() => [lane]);
  installations.beginPreparation(lane);
  const events: string[] = [];
  const stopping = installations.stop(lane, async () => {
    events.push("released");
  });
  await Promise.resolve();
  expect(events).toEqual([]);
  installations.finishPreparation(lane);
  await stopping;
  expect(events).toEqual(["released"]);
});

test("a build cannot start on a lane whose stop has begun", async () => {
  const installations = new OneInstallations(() => [lane]);
  const release = Promise.withResolvers<void>();
  const stopping = installations.stop(lane, () => release.promise);
  await expect(installations.ensure(target, owner, async () => undefined)).rejects.toThrow("stopping");
  release.resolve();
  await stopping;
});

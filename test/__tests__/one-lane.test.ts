import { expect, test } from "bun:test";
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

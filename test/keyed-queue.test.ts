import { expect, test } from "bun:test";
import { createKeyedQueue } from "../src/keyed-queue";

test("tasks with the same key run one at a time, even after a failure", async () => {
  const serialize = createKeyedQueue();
  const first = Promise.withResolvers<void>();
  const events: string[] = [];
  const failing = serialize("app", async () => {
    events.push("first start");
    await first.promise;
    throw new Error("build failed");
  });
  const second = serialize("app", async () => {
    events.push("second start");
    return "built";
  });
  await Promise.resolve();
  expect(events).toEqual(["first start"]);
  first.resolve();
  await expect(failing).rejects.toThrow("build failed");
  await expect(second).resolves.toBe("built");
  expect(events).toEqual(["first start", "second start"]);
});

test("tasks with different keys run side by side", async () => {
  const serialize = createKeyedQueue();
  const blocked = Promise.withResolvers<void>();
  const slow = serialize("first", () => blocked.promise);
  await expect(serialize("second", async () => "done")).resolves.toBe("done");
  blocked.resolve();
  await slow;
});

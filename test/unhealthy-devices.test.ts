import { describe, expect, test } from "bun:test";
import { withoutBootTimeout, withUnhealthyMark, type UnhealthyDevice } from "../src/state";

const now = new Date("2026-12-09T12:00:00.000Z");

describe("unhealthy device marks", () => {
  test("record the boot timeout with its cause and time", () => {
    expect(
      withUnhealthyMark(
        [],
        { deviceId: "Pixel_API_36_Play", platform: "android", causes: ["did not finish booting within 240s"], kind: "boot-timeout" },
        now,
      ),
    ).toEqual([
      {
        deviceId: "Pixel_API_36_Play",
        platform: "android",
        causes: ["did not finish booting within 240s"],
        kind: "boot-timeout",
        since: "2026-12-09T12:00:00.000Z",
      },
    ]);
  });

  test("a passing health check clears any mark on that device", () => {
    const marked: UnhealthyDevice[] = [
      { deviceId: "A", platform: "android", causes: ["boot"], kind: "boot-timeout", since: "x" },
      { deviceId: "B", platform: "android", causes: ["network"], kind: "health-check", since: "x" },
    ];
    expect(withUnhealthyMark(marked, { deviceId: "A", platform: "android", causes: [], kind: "health-check" }, now)).toEqual([
      marked[1],
    ]);
  });

  test("a successful boot clears a boot timeout but keeps a failed health check", () => {
    const marked: UnhealthyDevice[] = [
      { deviceId: "A", platform: "android", causes: ["boot"], kind: "boot-timeout", since: "x" },
      { deviceId: "B", platform: "android", causes: ["network"], kind: "health-check", since: "x" },
      { deviceId: "C", platform: "android", causes: ["locale"], since: "x" },
    ];
    expect(withoutBootTimeout(marked, "A")).toEqual([marked[1], marked[2]]);
    expect(withoutBootTimeout(marked, "B")).toEqual(marked);
    expect(withoutBootTimeout(marked, "C")).toEqual(marked);
  });
});

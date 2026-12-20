import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadProjectConfig, projectLanesReader, type LanesConfig } from "../src/config";
import { devicesHeldByStockLanes, stockKeepReason } from "../src/lanes";
import type { FleetSession } from "../src/state";

const projectRoots: string[] = [];
let warn: ReturnType<typeof spyOn>;

beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  for (const projectRoot of projectRoots.splice(0)) fs.rmSync(projectRoot, { recursive: true });
});

function writeProjectFile(projectRoot: string, contents: string): void {
  fs.mkdirSync(path.join(projectRoot, ".sim-fleet"), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, ".sim-fleet", "project.json"), contents);
}

function writeLanes(projectRoot: string, lanes: unknown): void {
  writeProjectFile(projectRoot, JSON.stringify({ schemaVersion: 1, lanes }));
}

function projectWithLanes(lanes: LanesConfig): string {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-lanes-"));
  projectRoots.push(projectRoot);
  writeLanes(projectRoot, lanes);
  return projectRoot;
}

const stockPool = { iosStockSimulators: ["iPhone 17 (simfleet stock 1)"] };

describe("project lane pools", () => {
  test("an edit to a pool shows on the next read", () => {
    const projectRoot = projectWithLanes(stockPool);
    const readLanes = projectLanesReader(projectRoot, undefined);
    expect(readLanes()).toEqual(stockPool);

    const grown = { iosStockSimulators: [...stockPool.iosStockSimulators, "iPhone 17 iOS 26 (simfleet stock 1)"] };
    writeLanes(projectRoot, grown);

    expect(readLanes()).toEqual(grown);
  });

  test.each([
    ["does not parse", '{ "schemaVersion": 1, "lanes": {'],
    ["is null", "null"],
    ["has another schema version", JSON.stringify({ schemaVersion: 2, lanes: {} })],
    ["has a pool that is not a list", JSON.stringify({ schemaVersion: 1, lanes: { iosSimulators: {} } })],
    ["has a pool that is a string", JSON.stringify({ schemaVersion: 1, lanes: { iosSimulators: "iPhone 17" } })],
    ["has lanes that are a list", JSON.stringify({ schemaVersion: 1, lanes: ["iPhone 17"] })],
    ["has a pool with a non-string entry", JSON.stringify({ schemaVersion: 1, lanes: { iosSimulators: [null] } })],
    ["declares no lanes", JSON.stringify({ schemaVersion: 1 })],
    ["has null lanes", JSON.stringify({ schemaVersion: 1, lanes: null })],
  ])("a project.json that %s keeps the last valid pools", (_case, contents) => {
    const projectRoot = projectWithLanes(stockPool);
    const readLanes = projectLanesReader(projectRoot, undefined);
    readLanes();

    writeProjectFile(projectRoot, contents);

    expect(readLanes()).toEqual(stockPool);
  });

  test("empty lanes drop every fixed pool", () => {
    const projectRoot = projectWithLanes(stockPool);
    const readLanes = projectLanesReader(projectRoot, undefined);
    readLanes();

    writeLanes(projectRoot, {});

    expect(readLanes()).toEqual({});
  });

  test("keys under lanes that start with _ are comments, ignored without a warning", () => {
    const projectRoot = projectWithLanes(stockPool);
    const readLanes = projectLanesReader(projectRoot, undefined);

    writeLanes(projectRoot, { ...stockPool, _comment: "stock pools are for push tests" });

    expect(readLanes()).toEqual(stockPool);
    expect(warn).not.toHaveBeenCalled();
  });

  test("a misspelled pool key is ignored with one warning naming it", () => {
    const projectRoot = projectWithLanes(stockPool);
    const readLanes = projectLanesReader(projectRoot, undefined);

    writeLanes(projectRoot, { ...stockPool, iosSimulator: ["iPhone 17 (simfleet 1)"] });
    readLanes();

    expect(readLanes()).toEqual(stockPool);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("iosSimulator");
  });

  test("a misspelled pool key warns again after it was fixed and comes back", () => {
    const projectRoot = projectWithLanes(stockPool);
    const readLanes = projectLanesReader(projectRoot, undefined);
    const misspelled = { ...stockPool, androidAvd: ["Pixel_API_36_Play"] };

    writeLanes(projectRoot, misspelled);
    readLanes();
    writeLanes(projectRoot, stockPool);
    readLanes();
    writeLanes(projectRoot, misspelled);
    readLanes();

    expect(warn).toHaveBeenCalledTimes(2);
  });

  test("a project that never declared lanes reads as no pools, without a warning", () => {
    const projectRoot = projectWithLanes(stockPool);
    writeProjectFile(projectRoot, JSON.stringify({ schemaVersion: 1 }));
    const readLanes = projectLanesReader(projectRoot, undefined);

    expect(readLanes()).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  test("a project without lanes warns again for a new problem after a valid read", () => {
    const projectRoot = projectWithLanes(stockPool);
    writeProjectFile(projectRoot, JSON.stringify({ schemaVersion: 1 }));
    const readLanes = projectLanesReader(projectRoot, undefined);

    writeProjectFile(projectRoot, "{");
    readLanes();
    writeProjectFile(projectRoot, JSON.stringify({ schemaVersion: 1 }));
    readLanes();
    writeLanes(projectRoot, { iosStockSimulators: "iPhone" });
    readLanes();

    expect(warn).toHaveBeenCalledTimes(2);
  });

  test("startup refuses a pool that is not a list of device names", () => {
    const projectRoot = projectWithLanes(stockPool);
    writeProjectFile(
      projectRoot,
      JSON.stringify({ schemaVersion: 1, nativeShells: {}, lanes: { androidAvds: "Pixel_API_36_Play" } }),
    );

    expect(() => loadProjectConfig(projectRoot)).toThrow("lanes.androidAvds");
  });

  test("a missing project.json keeps the last valid pools", () => {
    const projectRoot = projectWithLanes(stockPool);
    const readLanes = projectLanesReader(projectRoot, undefined);
    readLanes();

    fs.rmSync(path.join(projectRoot, ".sim-fleet", "project.json"));

    expect(readLanes()).toEqual(stockPool);
  });

  test("the same problem warns once until the file is valid again", () => {
    const projectRoot = projectWithLanes(stockPool);
    const readLanes = projectLanesReader(projectRoot, undefined);

    writeProjectFile(projectRoot, "{");
    readLanes();
    readLanes();
    expect(warn).toHaveBeenCalledTimes(1);

    writeLanes(projectRoot, stockPool);
    readLanes();
    writeProjectFile(projectRoot, "{");
    readLanes();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test("a different problem warns again without a valid read in between", () => {
    const projectRoot = projectWithLanes(stockPool);
    const readLanes = projectLanesReader(projectRoot, undefined);

    writeProjectFile(projectRoot, "{");
    readLanes();
    writeLanes(projectRoot, { iosStockSimulators: "iPhone" });
    readLanes();
    readLanes();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1][0])).toContain("lanes.iosStockSimulators");
  });
});

describe("devices held by stock lanes", () => {
  function lane(simulatorUdid: string, kind: { stock?: boolean; tablet?: boolean }): FleetSession {
    return { simulatorUdid, ...kind } as FleetSession;
  }

  test("lists the devices of stock and tablet lanes, not slim ones", () => {
    const held = devicesHeldByStockLanes([
      lane("STOCK-UDID", { stock: true }),
      lane("Pixel_Tablet_API_36_Stock", { stock: true, tablet: true }),
      lane("SLIM-UDID", {}),
    ]);

    expect([...held].sort()).toEqual(["Pixel_Tablet_API_36_Stock", "STOCK-UDID"]);
  });
});

describe("why auto-slim keeps a device stock", () => {
  const keepers = {
    stockPoolNames: new Set(["iPhone 17 (simfleet stock 1)"]),
    stockLaneDeviceIds: new Set(["HELD-UDID"]),
    optedOutDeviceIds: new Set(["OPTED-OUT-UDID"]),
  };

  test.each([
    [{ id: "POOL-UDID", name: "iPhone 17 (simfleet stock 1)" }, "in a stock or tablet lane pool"],
    [{ id: "HELD-UDID", name: "iPhone 17" }, "held by a stock or tablet lane"],
    [{ id: "OPTED-OUT-UDID", name: "iPhone 17" }, "restored or booted stock on request, until slimmed again"],
    [{ id: "OTHER-UDID", name: "iPhone 17" }, null],
  ])("%o is kept stock because: %s", (device, reason) => {
    expect(stockKeepReason(device, keepers)).toBe(reason);
  });
});

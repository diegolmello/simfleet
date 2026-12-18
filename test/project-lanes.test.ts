import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectLanesReader, type LanesConfig } from "../src/config";
import { lanePoolCandidates } from "../src/lanes";

const projectRoots: string[] = [];

function projectWithLanes(lanes: LanesConfig): string {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-lanes-"));
  projectRoots.push(projectRoot);
  writeProjectFile(projectRoot, JSON.stringify({ schemaVersion: 1, lanes }));
  return projectRoot;
}

function writeProjectFile(projectRoot: string, contents: string): void {
  fs.mkdirSync(path.join(projectRoot, ".sim-fleet"), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, ".sim-fleet", "project.json"), contents);
}

afterEach(() => {
  for (const projectRoot of projectRoots.splice(0)) fs.rmSync(projectRoot, { recursive: true });
});

const installed = [
  { id: "STOCK-1", name: "iPhone 17 (simfleet stock 1)", state: "Shutdown" },
  { id: "STOCK-2", name: "iPhone 17 iOS 26 (simfleet stock 1)", state: "Shutdown" },
];

describe("project lane pools", () => {
  test("a device added to a pool in project.json is a candidate on the next read", () => {
    const projectRoot = projectWithLanes({ iosStockSimulators: ["iPhone 17 (simfleet stock 1)"] });
    const readLanes = projectLanesReader(projectRoot, undefined);
    expect(lanePoolCandidates(installed, readLanes(), "ios", "stock").map((device) => device.id)).toEqual([
      "STOCK-1",
    ]);

    writeProjectFile(
      projectRoot,
      JSON.stringify({
        schemaVersion: 1,
        lanes: { iosStockSimulators: ["iPhone 17 (simfleet stock 1)", "iPhone 17 iOS 26 (simfleet stock 1)"] },
      }),
    );

    expect(lanePoolCandidates(installed, readLanes(), "ios", "stock").map((device) => device.id)).toEqual([
      "STOCK-1",
      "STOCK-2",
    ]);
  });

  test("a project.json that does not parse keeps the last pools that did", () => {
    const lanes = { iosStockSimulators: ["iPhone 17 (simfleet stock 1)"] };
    const projectRoot = projectWithLanes(lanes);
    const readLanes = projectLanesReader(projectRoot, undefined);
    expect(readLanes()).toEqual(lanes);
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    writeProjectFile(projectRoot, '{ "schemaVersion": 1, "lanes": {');

    expect(readLanes()).toEqual(lanes);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

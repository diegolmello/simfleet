import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("inventory verifies each simulator with its lane project's profile", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-profiles-"));
  const fixtures = path.join(import.meta.dir, "..", "fixtures");
  const sessions = ["alpha", "beta"].map((name) => ({
    simulatorUdid: name,
    projectRoot: path.join(fixtures, name),
  }));
  fs.writeFileSync(path.join(directory, "state.json"), JSON.stringify({ version: 2, sessions }));
  fs.writeFileSync(path.join(directory, "simslim"), `#!/bin/sh
case "$1" in
  list) echo '[{"udid":"alpha","memory":{},"managedDisabled":1},{"udid":"beta","memory":{},"managedDisabled":1}]' ;;
  verify) echo "$@" >> "$SIM_FLEET_STATE_DIR/calls"; echo '{"ok":true}' ;;
esac
`, { mode: 0o755 });
  const systemModule = path.join(import.meta.dir, "..", "..", "src", "system.ts");
  const completed = Bun.spawnSync([process.execPath, "-e", `
    import { getSimSlimInventory } from ${JSON.stringify(systemModule)};
    await getSimSlimInventory();
  `], {
    env: {
      ...process.env,
      PATH: `${directory}${path.delimiter}${process.env.PATH}`,
      SIM_FLEET_PROJECT_ROOT: path.join(fixtures, "alpha"),
      SIM_FLEET_STATE_DIR: directory,
    },
  });
  expect(completed.exitCode).toBe(0);
  expect(fs.readFileSync(path.join(directory, "calls"), "utf8").trim().split("\n").sort()).toEqual([
    "verify alpha --json",
    `verify beta --profile ${path.join(fixtures, "beta", "profiles", "beta.json")} --json`,
  ]);
});

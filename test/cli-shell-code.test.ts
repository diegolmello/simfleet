import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";

const cli = path.join(import.meta.dir, "..", "bin", "simfleet.ts");
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => Response.json({ error: "fleet unavailable" }, { status: 503 }),
});
afterAll(() => server.stop(true));

function evalStatus(command: string) {
  const script = `eval "$(${process.execPath} ${cli} ${command})"; status=$?; echo "status=$status lane=$SIMFLEET_LANE_ID"`;
  return spawnSync("/bin/sh", ["-c", script], {
    cwd: import.meta.dir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SIM_FLEET_URL: `http://127.0.0.1:${server.port}`,
      SIMFLEET_AGENT: "claude",
      SIMFLEET_SESSION_ID: "test-session",
    },
  });
}

describe("shell code output", () => {
  test("makes eval fail when lane env fails", () => {
    const shell = evalStatus("lane env");
    expect(shell.stdout.trim()).toBe("status=1 lane=");
    expect(shell.stderr).toContain("fleet unavailable");
  });

  test("makes eval fail when lane up --export is misused", () => {
    expect(evalStatus("lane up windows --export").stdout.trim()).toBe("status=1 lane=");
  });

  test("keeps stdout free of shell code when lane up prints JSON", () => {
    const run = spawnSync(process.execPath, [cli, "lane", "up", "windows"], { cwd: import.meta.dir, encoding: "utf8" });
    expect(run.status).not.toBe(0);
    expect(run.stdout).toBe("");
  });
});

import { expect, test } from "bun:test";
import path from "node:path";

test("bare lane down requests only the current project and stops only controlled lanes", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const stopped: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET") {
        const owner = { agent: "codex", sessionId: "parent" };
        const lanes = [
          { id: "own", owner },
          { id: "child", owner: { ...owner, sessionId: "parent/child" } },
          { id: "unrelated", owner: { ...owner, sessionId: "other" } },
        ];
        if (url.searchParams.get("worktreePath") !== root) lanes.push({ id: "second-project", owner });
        return Response.json({ lanes });
      }
      stopped.push(url.pathname);
      return Response.json({});
    },
  });
  try {
    const cli = Bun.spawn([process.execPath, "bin/simfleet.ts", "lane", "down"], {
      cwd: root,
      env: {
        ...process.env,
        SIM_FLEET_URL: server.url.origin,
        SIMFLEET_AGENT: "codex",
        SIMFLEET_SESSION_ID: "parent",
        SIMFLEET_SUBAGENT: "",
      },
    });
    expect(await cli.exited).toBe(0);
    expect(stopped).toEqual(["/api/v1/lanes/own/stop", "/api/v1/lanes/child/stop"]);
  } finally {
    server.stop(true);
  }
});

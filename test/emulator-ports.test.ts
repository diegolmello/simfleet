import { describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import net from "node:net";
import { claimedEmulatorConsolePorts, holdingPorts } from "../src/emulator-ports";

function claimStatus(...deviceIds: string[]): string {
  return JSON.stringify({
    success: true,
    data: { claims: deviceIds.map((id) => ({ device: { id, platform: "android" } })) },
  });
}

async function canListen(port: number): Promise<boolean> {
  const server = net.createServer();
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen({ host: "127.0.0.1", port }, () => server.close(() => resolve(true)));
  });
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("agent-device claimed emulator ports", () => {
  test("map live and stale emulator claims to their console ports, once each", () => {
    const live = claimStatus("emulator-5558");
    const stale = claimStatus("emulator-5556", "emulator-5558");
    expect(claimedEmulatorConsolePorts([live, stale]).sort()).toEqual([5556, 5558]);
  });

  test("ignore physical devices and output that is not a claim listing", () => {
    expect(claimedEmulatorConsolePorts([claimStatus("R58M94WMKBW"), "", "not json", "{}", "null"])).toEqual([]);
  });

  test("skip serials whose number is not a TCP port", () => {
    expect(claimedEmulatorConsolePorts([claimStatus("emulator-99999", "emulator-0", "emulator-5560")])).toEqual([5560]);
  });

  test("skip null claims and keep reading the rest", () => {
    const listing = JSON.stringify({ data: { claims: [null, { device: { id: "emulator-5560" } }] } });
    expect(claimedEmulatorConsolePorts([listing])).toEqual([5560]);
  });
});

describe("holding ports", () => {
  test("keep each port unbindable while the work runs and free it after", async () => {
    const port = await freePort();
    const bindableDuringWork = await holdingPorts([port], () => canListen(port));
    expect(bindableDuringWork).toBe(false);
    expect(await canListen(port)).toBe(true);
  });

  test("skip a port another process already holds and still run the work", async () => {
    const taken = net.createServer();
    await new Promise<void>((resolve) => taken.listen({ host: "127.0.0.1", port: 0 }, resolve));
    const { port } = taken.address() as net.AddressInfo;
    expect(await holdingPorts([port], async () => "ran")).toBe("ran");
    await new Promise((resolve) => taken.close(resolve));
  });

  test("return while another process keeps a connection to a held port open", async () => {
    const port = await freePort();
    let client: Subprocess | undefined;
    const holding = holdingPorts([port], async () => {
      const connected = Bun.spawn(
        [
          process.execPath,
          "-e",
          `require("node:net").connect(${port}, "127.0.0.1", () => console.log("connected")); setInterval(() => {}, 1000);`,
        ],
        { stdout: "pipe" },
      );
      client = connected;
      const reader = connected.stdout.getReader();
      await reader.read();
      reader.releaseLock();
      return "booted";
    });
    const outcome = await Promise.race([
      holding,
      new Promise((resolve) => setTimeout(() => resolve("still holding"), 3_000)),
    ]);
    client?.kill();
    expect(outcome).toBe("booted");
  });

  test("free the ports when the work fails", async () => {
    const port = await freePort();
    await expect(holdingPorts([port], () => Promise.reject(new Error("boot failed")))).rejects.toThrow(
      "boot failed",
    );
    expect(await canListen(port)).toBe(true);
  });
});

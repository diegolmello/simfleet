import { describe, expect, test } from "bun:test";
import { fetchWithReconnect, retriesConnection } from "../src/server-fetch";

const url = new URL("http://127.0.0.1:1/api/v1/status");
const refused = Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
const reset = Object.assign(new Error("socket closed"), { code: "ECONNRESET" });

function flakyFetch(failures: unknown[]) {
  const calls: Array<RequestInit | undefined> = [];
  const fetch = async (_url: URL, init?: RequestInit) => {
    calls.push(init);
    const failure = failures.shift();
    if (failure) throw failure;
    return new Response("ok");
  };
  return { fetch, calls };
}

describe("server reconnect", () => {
  test("retries a refused connection for any method and a dropped one only for reads", () => {
    expect(retriesConnection(refused, { method: "POST" })).toBe(true);
    expect(retriesConnection(reset, undefined)).toBe(true);
    expect(retriesConnection(reset, { method: "POST" })).toBe(false);
  });

  test("rides out a restart of a server it does not manage", async () => {
    const { fetch, calls } = flakyFetch([refused, refused, refused]);
    const response = await fetchWithReconnect(url, { method: "POST" }, { fetch, startServer: null, intervalMs: 1 });
    expect(await response.text()).toBe("ok");
    expect(calls).toHaveLength(4);
  });

  test("gives up once the reconnect window passes", async () => {
    const { fetch } = flakyFetch(Array.from({ length: 1000 }, () => refused));
    const attempt = fetchWithReconnect(url, undefined, {
      fetch,
      startServer: null,
      reconnectMs: 20,
      intervalMs: 5,
    });
    await expect(attempt).rejects.toBe(refused);
  });

  test("never resends a write the server may have received", async () => {
    const { fetch, calls } = flakyFetch([reset]);
    await expect(
      fetchWithReconnect(url, { method: "POST" }, { fetch, startServer: null, intervalMs: 1 }),
    ).rejects.toBe(reset);
    expect(calls).toHaveLength(1);
  });

  test("gives a started server the full reconnect window", async () => {
    const { fetch, calls } = flakyFetch([refused, refused, refused]);
    const slowStart = () => new Promise<void>((resolve) => setTimeout(resolve, 40));
    await fetchWithReconnect(url, undefined, { fetch, startServer: slowStart, reconnectMs: 30, intervalMs: 1 });
    expect(calls).toHaveLength(4);
  });

  test("starts a server it manages once, then retries", async () => {
    const { fetch, calls } = flakyFetch([refused]);
    let starts = 0;
    const startServer = async () => {
      starts += 1;
    };
    await fetchWithReconnect(url, undefined, { fetch, startServer, intervalMs: 1 });
    expect(starts).toBe(1);
    expect(calls).toHaveLength(2);
  });
});

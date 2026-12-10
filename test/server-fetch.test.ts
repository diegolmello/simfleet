import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { fetchWithReconnect, retriesConnection } from "../src/server-fetch";

const url = new URL("http://127.0.0.1:1/api/v1/status");
const refused = Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
const reset = Object.assign(new Error("socket closed"), { code: "ECONNRESET" });
const RECONNECT_WINDOW_MS = 30_000;

let skipWaits: ReturnType<typeof spyOn>;

beforeEach(() => {
  skipWaits = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => {
    run();
    return 0;
  }) as unknown as typeof setTimeout);
});

afterEach(() => {
  skipWaits.mockRestore();
  setSystemTime();
});

function advanceClock(milliseconds: number) {
  setSystemTime(new Date(Date.now() + milliseconds));
}

function flakyFetch(failures: unknown[], onCall: () => void = () => {}) {
  const calls: Array<RequestInit | undefined> = [];
  const fetch = async (_url: URL, init?: RequestInit) => {
    calls.push(init);
    onCall();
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
    const { fetch, calls } = flakyFetch([refused, refused]);
    const response = await fetchWithReconnect(url, { method: "POST" }, { fetch, startServer: null });
    expect(await response.text()).toBe("ok");
    expect(calls).toHaveLength(3);
  });

  test("gives up once the reconnect window passes", async () => {
    const { fetch, calls } = flakyFetch(
      Array.from({ length: 10 }, () => refused),
      () => advanceClock(RECONNECT_WINDOW_MS + 1),
    );
    await expect(fetchWithReconnect(url, undefined, { fetch, startServer: null })).rejects.toBe(refused);
    expect(calls).toHaveLength(2);
  });

  test("never resends a write the server may have received", async () => {
    const { fetch, calls } = flakyFetch([reset]);
    await expect(fetchWithReconnect(url, { method: "POST" }, { fetch, startServer: null })).rejects.toBe(
      reset,
    );
    expect(calls).toHaveLength(1);
  });

  test("gives a server it starts the full reconnect window", async () => {
    const { fetch, calls } = flakyFetch([refused, refused]);
    const slowStart = async () => advanceClock(RECONNECT_WINDOW_MS + 1);
    await fetchWithReconnect(url, undefined, { fetch, startServer: slowStart });
    expect(calls).toHaveLength(3);
  });

  test("starts a server it manages once, then retries", async () => {
    const { fetch, calls } = flakyFetch([refused]);
    let starts = 0;
    const startServer = async () => {
      starts += 1;
    };
    await fetchWithReconnect(url, undefined, { fetch, startServer });
    expect(starts).toBe(1);
    expect(calls).toHaveLength(2);
  });
});

export const SERVER_RECONNECT_MS = 30_000;
const RECONNECT_INTERVAL_MS = 1_000;

type Fetch = (url: URL, init?: RequestInit) => Promise<Response>;

/**
 * A refused connection never reached the server, so any request may retry it;
 * a connection dropped mid-request may have reached it, so only reads retry.
 */
export function retriesConnection(error: unknown, init?: RequestInit): boolean {
  if ((error as { code?: unknown })?.code === "ConnectionRefused") return true;
  const method = (init?.method || "GET").toUpperCase();
  return method === "GET" || method === "HEAD";
}

/**
 * Rides out a server restart: when the server does not answer, it starts it once
 * (when the CLI manages it) and retries for up to `reconnectMs`.
 */
export async function fetchWithReconnect(
  url: URL,
  init: RequestInit | undefined,
  options: {
    fetch: Fetch;
    startServer: (() => Promise<void>) | null;
    reconnectMs?: number;
    intervalMs?: number;
  },
): Promise<Response> {
  const deadline = Date.now() + (options.reconnectMs ?? SERVER_RECONNECT_MS);
  let startServer = options.startServer;
  for (;;) {
    try {
      return await options.fetch(url, init);
    } catch (error) {
      if (!retriesConnection(error, init)) throw error;
      if (startServer) {
        await startServer();
        startServer = null;
        continue;
      }
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? RECONNECT_INTERVAL_MS));
    }
  }
}

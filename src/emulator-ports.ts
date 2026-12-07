import net from "node:net";

const EMULATOR_SERIAL = /^emulator-(\d+)$/;
const MAX_TCP_PORT = 65_535;

type ClaimListing = { data?: { claims?: unknown } };
type Claim = { device?: { id?: unknown } } | null;

function parseClaimListing(output: string): ClaimListing | null {
  try {
    return JSON.parse(output) as ClaimListing;
  } catch {
    return {};
  }
}

export function claimedEmulatorConsolePorts(claimListings: string[]): number[] {
  const ports = new Set<number>();
  for (const listing of claimListings) {
    const claims = parseClaimListing(listing)?.data?.claims;
    for (const claim of Array.isArray(claims) ? (claims as Claim[]) : []) {
      const serial = claim?.device?.id;
      const match = typeof serial === "string" ? serial.match(EMULATOR_SERIAL) : null;
      const port = match ? Number(match[1]) : 0;
      if (port >= 1 && port <= MAX_TCP_PORT) ports.add(port);
    }
  }
  return [...ports];
}

function listenIfFree(port: number): Promise<net.Server | null> {
  const server = net.createServer((socket) => socket.destroy());
  return new Promise((resolve) => {
    server.once("error", () => resolve(null));
    server.listen({ host: "127.0.0.1", port }, () => resolve(server));
  });
}

function close(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/**
 * An emulator's serial is emulator-<console port>, and avdslim boots onto the
 * lowest console port it can bind on 127.0.0.1, so holding a port keeps the
 * emulator that `work` starts off that serial.
 */
export async function holdingPorts<T>(ports: number[], work: () => Promise<T>): Promise<T> {
  const held = (await Promise.all(ports.map(listenIfFree))).filter(
    (server): server is net.Server => server !== null,
  );
  try {
    return await work();
  } finally {
    await Promise.all(held.map(close));
  }
}

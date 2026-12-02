// Video socket format: https://github.com/Genymobile/scrcpy/blob/v4.1/app/src/demuxer.c

const DEVICE_NAME_LENGTH = 64;
const HEADER_LENGTH = 12;

export type ScrcpyVideoEvent =
  | { kind: "device"; name: string }
  | { kind: "size"; width: number; height: number }
  | { kind: "packet"; payload: Uint8Array; isConfig: boolean; isKeyFrame: boolean };

type Protocol = {
  codecHeaderLength: number;
  sessionHeaders: boolean;
  configFlag: bigint;
  keyFrameFlag: bigint;
};

const PROTOCOL_3: Protocol = {
  codecHeaderLength: 12,
  sessionHeaders: false,
  configFlag: 1n << 63n,
  keyFrameFlag: 1n << 62n,
};

const PROTOCOL_4: Protocol = {
  codecHeaderLength: 4,
  sessionHeaders: true,
  configFlag: 1n << 62n,
  keyFrameFlag: 1n << 61n,
};

function protocolFor(scrcpyVersion: string): Protocol {
  const major = Number.parseInt(scrcpyVersion, 10);
  return major >= 4 ? PROTOCOL_4 : PROTOCOL_3;
}

/** Accumulates socket chunks and hands out exact-length reads. */
class ByteQueue {
  private chunks: Uint8Array[] = [];
  private length = 0;

  push(chunk: Uint8Array) {
    this.chunks.push(chunk);
    this.length += chunk.length;
  }

  get size() {
    return this.length;
  }

  peek(count: number): Uint8Array | null {
    if (this.length < count) return null;
    const out = new Uint8Array(count);
    let offset = 0;
    for (const chunk of this.chunks) {
      const take = Math.min(chunk.length, count - offset);
      out.set(chunk.subarray(0, take), offset);
      offset += take;
      if (offset === count) break;
    }
    return out;
  }

  take(count: number): Uint8Array | null {
    const out = this.peek(count);
    if (!out) return null;
    let remaining = count;
    while (remaining > 0) {
      const head = this.chunks[0]!;
      if (head.length <= remaining) {
        this.chunks.shift();
        remaining -= head.length;
      } else {
        this.chunks[0] = head.subarray(remaining);
        remaining = 0;
      }
    }
    this.length -= count;
    return out;
  }
}

export class ScrcpyVideoParser {
  private queue = new ByteQueue();
  private stage: "dummy" | "name" | "codec" | "frames" = "dummy";
  private protocol: Protocol;

  constructor(scrcpyVersion: string) {
    this.protocol = protocolFor(scrcpyVersion);
  }

  push(chunk: Uint8Array): ScrcpyVideoEvent[] {
    this.queue.push(chunk);
    const events: ScrcpyVideoEvent[] = [];
    for (;;) {
      const event = this.next();
      if (event === null) return events;
      if (event !== "skip") events.push(event);
    }
  }

  private next(): ScrcpyVideoEvent | "skip" | null {
    if (this.stage === "dummy") {
      if (!this.queue.take(1)) return null;
      this.stage = "name";
      return "skip";
    }
    if (this.stage === "name") {
      const name = this.queue.take(DEVICE_NAME_LENGTH);
      if (!name) return null;
      this.stage = "codec";
      return { kind: "device", name: new TextDecoder().decode(name).replace(/\0.*$/s, "") };
    }
    if (this.stage === "codec") {
      const codec = this.queue.take(this.protocol.codecHeaderLength);
      if (!codec) return null;
      this.stage = "frames";
      if (this.protocol.sessionHeaders) return "skip";
      const view = new DataView(codec.buffer);
      return { kind: "size", width: view.getUint32(4), height: view.getUint32(8) };
    }
    const header = this.queue.peek(HEADER_LENGTH);
    if (!header) return null;
    const view = new DataView(header.buffer);
    if (this.protocol.sessionHeaders && (header[0]! & 0x80) !== 0) {
      this.queue.take(HEADER_LENGTH);
      return { kind: "size", width: view.getUint32(4), height: view.getUint32(8) };
    }
    const size = view.getUint32(8);
    if (this.queue.size < HEADER_LENGTH + size) return null;
    this.queue.take(HEADER_LENGTH);
    const payload = this.queue.take(size)!;
    const ptsAndFlags = view.getBigUint64(0);
    return {
      kind: "packet",
      payload,
      isConfig: (ptsAndFlags & this.protocol.configFlag) !== 0n,
      isKeyFrame: (ptsAndFlags & this.protocol.keyFrameFlag) !== 0n,
    };
  }
}

import { describe, expect, test } from "bun:test";
import { ScrcpyVideoParser, type ScrcpyVideoEvent } from "../src/scrcpy-video";

const CONFIG_PAYLOAD = new Uint8Array([0, 0, 0, 1, 0x67, 0x42]);
const KEY_FRAME_PAYLOAD = new Uint8Array([0, 0, 0, 1, 0x65, 0xb8, 0x00]);

function bytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32(...values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((value, index) => view.setUint32(index * 4, value));
  return out;
}

function deviceIntro(name: string): Uint8Array {
  const nameField = new Uint8Array(64);
  nameField.set(new TextEncoder().encode(name));
  return bytes(new Uint8Array([0]), nameField);
}

function mediaPacket(ptsAndFlags: bigint, payload: Uint8Array): Uint8Array {
  const header = new Uint8Array(12);
  const view = new DataView(header.buffer);
  view.setBigUint64(0, ptsAndFlags);
  view.setUint32(8, payload.length);
  return bytes(header, payload);
}

function sessionHeader(width: number, height: number): Uint8Array {
  return u32(0x8000_0000, width, height);
}

const H264 = 0x6832_3634;

const scrcpy4Stream = bytes(
  deviceIntro("sdk_gphone64_arm64"),
  u32(H264),
  sessionHeader(576, 1280),
  mediaPacket(1n << 62n, CONFIG_PAYLOAD),
  mediaPacket((1n << 61n) | 33_000n, KEY_FRAME_PAYLOAD),
);

const expectedEvents: ScrcpyVideoEvent[] = [
  { kind: "device", name: "sdk_gphone64_arm64" },
  { kind: "size", width: 576, height: 1280 },
  { kind: "packet", payload: CONFIG_PAYLOAD, isConfig: true, isKeyFrame: false },
  { kind: "packet", payload: KEY_FRAME_PAYLOAD, isConfig: false, isKeyFrame: true },
];

describe("scrcpy video parser", () => {
  test("reads the size from scrcpy 4 session headers and the shifted packet flags", () => {
    expect(new ScrcpyVideoParser("4.1").push(scrcpy4Stream)).toEqual(expectedEvents);
  });

  test("reads the size from the scrcpy 3 codec header", () => {
    const stream = bytes(
      deviceIntro("sdk_gphone64_arm64"),
      u32(H264, 576, 1280),
      mediaPacket(1n << 63n, CONFIG_PAYLOAD),
      mediaPacket((1n << 62n) | 33_000n, KEY_FRAME_PAYLOAD),
    );

    expect(new ScrcpyVideoParser("3.3.4").push(stream)).toEqual(expectedEvents);
  });

  test("reports a new size when a scrcpy 4 session header arrives mid-stream", () => {
    const parser = new ScrcpyVideoParser("4.1");
    parser.push(scrcpy4Stream);

    expect(parser.push(sessionHeader(1280, 576))).toEqual([{ kind: "size", width: 1280, height: 576 }]);
  });

  test("waits for a whole packet when the stream arrives in small chunks", () => {
    const parser = new ScrcpyVideoParser("4.1");
    const events = Array.from(scrcpy4Stream).flatMap((byte) => parser.push(new Uint8Array([byte])));

    expect(events).toEqual(expectedEvents);
  });
});

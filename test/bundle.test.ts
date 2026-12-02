import { describe, expect, test } from "bun:test";
import { bundleStatus, launchMarker } from "../src/bundle";

const progress = (percent: number) =>
  ` BUNDLE  ./index.js ▓▓▓▓░░░░ ${percent}% (${percent * 10}/1000)`;
const finished = " BUNDLE  ./index.js ";
const settled = 5000;

function log(...lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

describe("lane bundle status", () => {
  test("is loading while Metro reports progress", () => {
    expect(bundleStatus(log(" INFO  Dev server ready.", progress(0), progress(95)), settled)).toEqual({
      state: "loading",
    });
  });

  test("is loaded once the progress-free BUNDLE line is followed by other output", () => {
    expect(bundleStatus(log(progress(95), finished, " LOG  Running app"), 0)).toEqual({
      state: "loaded",
      line: "BUNDLE  ./index.js",
    });
  });

  test("waits for the log to settle when the finished line is the last one", () => {
    const text = log(progress(95), finished);
    expect(bundleStatus(text, 200).state).toBe("loading");
    expect(bundleStatus(text, settled).state).toBe("loaded");
  });

  test("is failed when an ERROR line follows the finished line", () => {
    const status = bundleStatus(
      log(progress(99), finished, ' ERROR  Error: app/stacks/InsideStack.tsx: Unexpected token, expected ","'),
      settled,
    );
    expect(status).toEqual({
      state: "failed",
      error: 'Error: app/stacks/InsideStack.tsx: Unexpected token, expected ","',
    });
  });

  test("ignores device-connection ERROR lines that are not bundling errors", () => {
    const timeout =
      " ERROR  [timeout] connection terminated with Device for app='chat.rocket.android' after not responding for 60 seconds.";
    expect(bundleStatus(log(progress(0), finished, timeout), settled).state).toBe("loaded");
  });

  test("strips ANSI colour codes before matching", () => {
    const coloured = "\u001b[32m\u001b[7m\u001b[1m BUNDLE \u001b[22m\u001b[27m\u001b[39m\u001b[2m ./\u001b[22m\u001b[1mindex.js\u001b[22m ";
    expect(bundleStatus(log(coloured, " LOG  Running app"), 0).state).toBe("loaded");
  });

  test("counts only lines after the latest launch", () => {
    const text = log(progress(50), finished, " LOG  Running app") + launchMarker(new Date()) + log(progress(10));
    expect(bundleStatus(text, settled).state).toBe("loading");
    expect(bundleStatus(text + log(progress(99), finished, " LOG  Running app"), 0).state).toBe("loaded");
  });

  test("reports the newest build after a reload", () => {
    const text = log(finished, " ERROR  SyntaxError: boom", progress(20));
    expect(bundleStatus(text, settled).state).toBe("loading");
  });

  test("reads Expo's Bundled and Bundling failed lines", () => {
    expect(bundleStatus(log("iOS Bundled 1520ms index.js (5448 modules)"), 0).state).toBe("loaded");
    expect(bundleStatus(log("Android Bundling failed 812ms index.js (12 modules)"), 0).state).toBe("failed");
  });
});

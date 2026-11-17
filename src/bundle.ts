export type BundleStatus =
  | { state: "loading" }
  | { state: "loaded"; line: string }
  | { state: "failed"; error: string };

const LAUNCH_MARKER = "[simfleet] lane launch";
const TRAILING_FINISH_SETTLE_MS = 1500;
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -\/]*[@-~]/g;
const METRO_BUNDLE_PROGRESS = /^(?:PRE)?BUNDLE\s+\S+\s.*\d+%/;
const METRO_BUNDLE_FINISHED_OR_FAILED = /^(?:PRE)?BUNDLE\s+\S+$/;
const METRO_ERROR_TAG = /^ERROR\s+/;
const METRO_BUNDLING_ERROR = /^ERROR\s+(?:[\w.]*Error\b|\/)/;
const EXPO_BUNDLED = /\bBundled\s+\S+\s+\S+\s+\(\d+ modules?\)$/;
const EXPO_BUNDLING_FAILED = /\bBundling failed\b/;

export function launchMarker(launchedAt: Date): string {
  return `${LAUNCH_MARKER} ${launchedAt.toISOString()}\n`;
}

function linesSinceLatestLaunch(logText: string): string[] {
  const lines = logText
    .replace(ANSI_ESCAPE, "")
    .split(/\r?\n|\r/)
    .map((line) => line.trim());
  const latestLaunch = lines.reduce(
    (latest, line, index) => (line.startsWith(LAUNCH_MARKER) ? index : latest),
    -1,
  );
  return lines.slice(latestLaunch + 1).filter(Boolean);
}

export function bundleStatus(logText: string, logIdleMs: number): BundleStatus {
  const lines = linesSinceLatestLaunch(logText);
  let status: BundleStatus = { state: "loading" };
  let finishedOrFailedLine: string | null = null;
  for (const line of lines) {
    if (finishedOrFailedLine !== null) {
      status = METRO_BUNDLING_ERROR.test(line)
        ? { state: "failed", error: line.replace(METRO_ERROR_TAG, "") }
        : { state: "loaded", line: finishedOrFailedLine };
      finishedOrFailedLine = null;
    }
    if (METRO_BUNDLE_FINISHED_OR_FAILED.test(line)) finishedOrFailedLine = line;
    else if (METRO_BUNDLE_PROGRESS.test(line)) status = { state: "loading" };
    else if (EXPO_BUNDLED.test(line)) status = { state: "loaded", line };
    else if (EXPO_BUNDLING_FAILED.test(line)) status = { state: "failed", error: line };
  }
  if (finishedOrFailedLine !== null && logIdleMs >= TRAILING_FINISH_SETTLE_MS) {
    return { state: "loaded", line: finishedOrFailedLine };
  }
  return status;
}

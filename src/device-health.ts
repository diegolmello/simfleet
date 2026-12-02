import fs from "node:fs";
import type { DevicePlatform } from "./state";

export type ShellResult = { stdout: string; stderr: string; exitCode: number };
export type Shell = (args: string[]) => Promise<ShellResult>;

export type DeviceHealthReport = {
  deviceId: string;
  platform: DevicePlatform;
  healthy: boolean;
  causes: string[];
  repaired: string[];
  skipped: string[];
  checkedAt: string;
};

export const EXPECTED_LOCALE = "en-US";
const EXPECTED_REGION = "en_US";
const NETWORK_POLL_MS = 2_000;
const NETWORK_SETTLE_POLLS = 10;

export type AndroidProbe = {
  lockVerify: ShellResult;
  lockscreenDisabled: string;
  windowDump: string;
  forceRtl: string;
  fontScale: string;
  locale: string;
  connectivityDump: string;
  pingSucceeded: boolean;
};

export type AndroidFinding =
  | "lock-credential"
  | "lockscreen-enabled"
  | "keyguard-showing"
  | "force-rtl"
  | "font-scale"
  | "locale"
  | "network";

export function androidHasLockCredential(lockVerify: ShellResult): boolean {
  return !(lockVerify.exitCode === 0 && /verified successfully/i.test(lockVerify.stdout));
}

export function keyguardShowing(windowDump: string): boolean {
  const delegate = windowDump.match(/KeyguardServiceDelegate[\s\S]*?showing=(true|false)/);
  return delegate?.[1] === "true";
}

/** Android's own internet validation: the active network carries the VALIDATED capability. */
export function androidNetworkValidated(connectivityDump: string): boolean {
  return connectivityDump
    .split("\n")
    .filter((line) => line.trimStart().startsWith("NetworkAgentInfo{"))
    .some((line) => {
      const capabilities = line.match(/Capabilities: (\S+)/)?.[1] || "";
      return capabilities.split("&").includes("VALIDATED");
    });
}

function settingValue(raw: string): string | null {
  const value = raw.trim();
  return value === "" || value === "null" ? null : value;
}

export function fontScaleIsDefault(raw: string): boolean {
  const value = settingValue(raw);
  return value === null || Number(value) === 1;
}

export function androidFindings(probe: AndroidProbe): AndroidFinding[] {
  const findings: AndroidFinding[] = [];
  if (androidHasLockCredential(probe.lockVerify)) {
    findings.push("lock-credential");
  } else {
    if (probe.lockscreenDisabled.trim() !== "true") findings.push("lockscreen-enabled");
    if (keyguardShowing(probe.windowDump)) findings.push("keyguard-showing");
  }
  if (settingValue(probe.forceRtl) === "1") findings.push("force-rtl");
  if (!fontScaleIsDefault(probe.fontScale)) findings.push("font-scale");
  const locale = settingValue(probe.locale);
  if (locale !== null && locale !== EXPECTED_LOCALE) findings.push("locale");
  if (!androidNetworkValidated(probe.connectivityDump) && !probe.pingSucceeded) {
    findings.push("network");
  }
  return findings;
}

export function describeAndroidFinding(finding: AndroidFinding, probe: AndroidProbe): string {
  switch (finding) {
    case "lock-credential":
      return "lock-screen PIN/pattern/password set and its value is unknown (locksettings clear --old <credential>)";
    case "lockscreen-enabled":
      return "lock screen enabled";
    case "keyguard-showing":
      return "keyguard showing";
    case "force-rtl":
      return "global force-RTL debug flag on";
    case "font-scale":
      return `font scale ${probe.fontScale.trim()} (expected 1.0)`;
    case "locale":
      return `system locale ${probe.locale.trim()} (expected ${EXPECTED_LOCALE}; change it in Settings > System > Languages)`;
    case "network":
      return "no network: no validated network and ping 8.8.8.8 failed";
  }
}

export const ANDROID_REPAIRS: Record<AndroidFinding, string[][]> = {
  "lock-credential": [["locksettings", "clear"]],
  "lockscreen-enabled": [["locksettings", "set-disabled", "true"]],
  "keyguard-showing": [
    ["input", "keyevent", "KEYCODE_WAKEUP"],
    ["wm", "dismiss-keyguard"],
  ],
  "force-rtl": [["settings", "put", "global", "debug.force_rtl", "0"]],
  "font-scale": [["settings", "put", "system", "font_scale", "1.0"]],
  locale: [],
  network: [
    ["cmd", "connectivity", "airplane-mode", "disable"],
    ["svc", "wifi", "disable"],
    ["svc", "wifi", "enable"],
    ["svc", "data", "enable"],
  ],
};

export async function probeAndroid(shell: Shell): Promise<AndroidProbe> {
  const text = async (args: string[]) => (await shell(args)).stdout;
  const [lockVerify, lockscreenDisabled, windowDump, forceRtl, fontScale, locale, connectivityDump] =
    await Promise.all([
      shell(["locksettings", "verify"]),
      text(["locksettings", "get-disabled"]),
      text(["dumpsys", "window", "policy"]),
      text(["settings", "get", "global", "debug.force_rtl"]),
      text(["settings", "get", "system", "font_scale"]),
      text(["getprop", "persist.sys.locale"]),
      text(["dumpsys", "connectivity"]),
    ]);
  const pingSucceeded =
    androidNetworkValidated(connectivityDump) ||
    (await shell(["ping", "-c", "1", "-W", "3", "8.8.8.8"])).exitCode === 0;
  return {
    lockVerify,
    lockscreenDisabled,
    windowDump,
    forceRtl,
    fontScale,
    locale,
    connectivityDump,
    pingSucceeded,
  };
}

async function androidAppInstalled(shell: Shell, appId: string): Promise<boolean> {
  const result = await shell(["pm", "path", appId]);
  return result.exitCode === 0 && result.stdout.includes("package:");
}

type Sleep = (milliseconds: number) => Promise<void>;
const sleep: Sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitForAndroidNetwork(shell: Shell, wait: Sleep): Promise<AndroidProbe> {
  let probe = await probeAndroid(shell);
  for (let poll = 0; poll < NETWORK_SETTLE_POLLS && androidFindings(probe).includes("network"); poll += 1) {
    await wait(NETWORK_POLL_MS);
    probe = await probeAndroid(shell);
  }
  return probe;
}

/**
 * Repairs what a previous session may have left on an emulator, then reports
 * what is still wrong. App data is always cleared so app-level state (a forced
 * RTL preference, a signed-in user) never carries over to the next lane.
 */
export async function checkAndroidHealth(
  shell: Shell,
  deviceId: string,
  appId: string,
  wait: Sleep = sleep,
): Promise<DeviceHealthReport> {
  const before = await probeAndroid(shell);
  const found = androidFindings(before);
  for (const finding of found) {
    for (const command of ANDROID_REPAIRS[finding]) await shell(command);
  }
  const after = found.includes("network")
    ? await waitForAndroidNetwork(shell, wait)
    : found.length
      ? await probeAndroid(shell)
      : before;
  const remaining = androidFindings(after);
  const repaired = found
    .filter((finding) => !remaining.includes(finding))
    .map((finding) => `fixed: ${describeAndroidFinding(finding, before)}`);
  if (!remaining.length && (await androidAppInstalled(shell, appId))) {
    const cleared = await shell(["pm", "clear", appId]);
    if (cleared.exitCode !== 0 || !cleared.stdout.includes("Success")) {
      const cause = `pm clear ${appId} failed: ${cleared.stdout.trim()}`;
      return report(deviceId, "android", [cause], repaired, []);
    }
    repaired.push(`cleared app data of ${appId}`);
  }
  return report(
    deviceId,
    "android",
    remaining.map((finding) => describeAndroidFinding(finding, after)),
    repaired,
    [],
  );
}

export type IosProbe = {
  languages: ShellResult;
  locale: ShellResult;
  forceRtl: ShellResult;
  contentSize: string;
};

export type IosFinding = "language" | "locale" | "force-rtl" | "content-size";

export const DEFAULT_CONTENT_SIZE = "large";

/** `defaults read -g AppleLanguages` prints a plist array; the first entry is the UI language. */
export function firstAppleLanguage(output: string): string | null {
  const entry = output.match(/\(\s*"?([A-Za-z0-9_-]+)"?/);
  return entry?.[1] ?? null;
}

function defaultsValue(result: ShellResult): string | null {
  return result.exitCode === 0 ? result.stdout.trim() || null : null;
}

export function iosFindings(probe: IosProbe): IosFinding[] {
  const findings: IosFinding[] = [];
  const language = defaultsValue(probe.languages);
  if (language !== null && firstAppleLanguage(language) !== EXPECTED_LOCALE) findings.push("language");
  const locale = defaultsValue(probe.locale);
  if (locale !== null && locale !== EXPECTED_REGION) findings.push("locale");
  if (defaultsValue(probe.forceRtl) === "1") findings.push("force-rtl");
  const contentSize = probe.contentSize.trim();
  if (contentSize && contentSize !== DEFAULT_CONTENT_SIZE && contentSize !== "unsupported") {
    findings.push("content-size");
  }
  return findings;
}

export function describeIosFinding(finding: IosFinding, probe: IosProbe): string {
  switch (finding) {
    case "language":
      return `language ${firstAppleLanguage(probe.languages.stdout)} (expected ${EXPECTED_LOCALE})`;
    case "locale":
      return `region ${probe.locale.stdout.trim()} (expected ${EXPECTED_REGION})`;
    case "force-rtl":
      return "global force-RTL writing direction on";
    case "content-size":
      return `content size ${probe.contentSize.trim()} (expected ${DEFAULT_CONTENT_SIZE})`;
  }
}

export function iosRepairs(udid: string): Record<IosFinding, string[][]> {
  const globalDefaults = ["simctl", "spawn", udid, "defaults"];
  return {
    language: [[...globalDefaults, "write", "-g", "AppleLanguages", "-array", EXPECTED_LOCALE]],
    locale: [[...globalDefaults, "write", "-g", "AppleLocale", "-string", EXPECTED_REGION]],
    "force-rtl": [[...globalDefaults, "delete", "-g", "NSForceRightToLeftWritingDirection"]],
    "content-size": [["simctl", "ui", udid, "content_size", DEFAULT_CONTENT_SIZE]],
  };
}

export async function probeIos(xcrun: Shell, udid: string): Promise<IosProbe> {
  const readGlobal = (key: string) => xcrun(["simctl", "spawn", udid, "defaults", "read", "-g", key]);
  const [languages, locale, forceRtl, contentSize] = await Promise.all([
    readGlobal("AppleLanguages"),
    readGlobal("AppleLocale"),
    readGlobal("NSForceRightToLeftWritingDirection"),
    xcrun(["simctl", "ui", udid, "content_size"]),
  ]);
  return { languages, locale, forceRtl, contentSize: contentSize.stdout };
}

/** `get_app_container ... groups` prints one `<group id>\t<path>` line per App Group. */
export function appGroupContainers(output: string): string[] {
  return output
    .split("\n")
    .map((line) => line.trim().split(/\s+/).slice(1).join(" "))
    .filter((directory) => directory.startsWith("/"));
}

function emptyDirectory(directory: string): void {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory)) {
    fs.rmSync(`${directory}/${entry}`, { recursive: true, force: true });
  }
}

/**
 * The iOS counterpart of checkAndroidHealth. A simulator shares the host's
 * network, so there is nothing to check there. The app is uninstalled, which
 * drops its data container and its cached preferences, and its App Group
 * containers are emptied, so `native ensure` installs it fresh.
 */
export async function checkIosHealth(
  xcrun: Shell,
  udid: string,
  bundleId: string,
): Promise<DeviceHealthReport> {
  const before = await probeIos(xcrun, udid);
  const found = iosFindings(before);
  const repairs = iosRepairs(udid);
  for (const finding of found) {
    for (const command of repairs[finding]) await xcrun(command);
  }
  const after = found.length ? await probeIos(xcrun, udid) : before;
  const remaining = iosFindings(after);
  const repaired = found
    .filter((finding) => !remaining.includes(finding))
    .map((finding) => `fixed: ${describeIosFinding(finding, before)}`);
  const skipped = ["network: simulators share the host network"];
  const installed = await xcrun(["simctl", "get_app_container", udid, bundleId, "data"]);
  if (!remaining.length && installed.exitCode === 0) {
    const groups = await xcrun(["simctl", "get_app_container", udid, bundleId, "groups"]);
    await xcrun(["simctl", "terminate", udid, bundleId]);
    const uninstalled = await xcrun(["simctl", "uninstall", udid, bundleId]);
    if (uninstalled.exitCode !== 0) {
      const cause = `simctl uninstall ${bundleId} failed: ${uninstalled.stderr.trim()}`;
      return report(udid, "ios", [cause], repaired, skipped);
    }
    for (const directory of appGroupContainers(groups.stdout)) emptyDirectory(directory);
    repaired.push(`uninstalled ${bundleId} and emptied its App Group containers`);
  }
  return report(
    udid,
    "ios",
    remaining.map((finding) => describeIosFinding(finding, after)),
    repaired,
    skipped,
  );
}

function report(
  deviceId: string,
  platform: DevicePlatform,
  causes: string[],
  repaired: string[],
  skipped: string[],
): DeviceHealthReport {
  return {
    deviceId,
    platform,
    healthy: causes.length === 0,
    causes,
    repaired,
    skipped,
    checkedAt: new Date().toISOString(),
  };
}

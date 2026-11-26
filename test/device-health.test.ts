import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  androidFindings,
  androidHasLockCredential,
  androidNetworkValidated,
  appGroupContainers,
  checkAndroidHealth,
  checkIosHealth,
  firstAppleLanguage,
  fontScaleIsDefault,
  iosFindings,
  keyguardShowing,
  type AndroidProbe,
  type ShellResult,
} from "../src/device-health";

const ok = (stdout = ""): ShellResult => ({ stdout, stderr: "", exitCode: 0 });
const failed = (stdout = "", exitCode = 255): ShellResult => ({ stdout, stderr: "", exitCode });

const NO_CREDENTIAL = ok("Lock credential verified successfully\n");
const PIN_SET = failed("User has a lock credential, but old credential was not provided\n");

const windowPolicy = (showing: boolean) => `WINDOW MANAGER POLICY STATE (dumpsys window policy)
    mKeyguardOccluded=false mKeyguardOccludedChanged=false mPendingKeyguardOccluded=false
    KeyguardServiceDelegate
      showing=${showing}
      inputRestricted=false
      occluded=false`;

const VALIDATED_WIFI = `Active default network: 101
  NetworkAgentInfo{network{101}  handle{437197393933}  ni{WIFI CONNECTED extra: } Score(Policies : TRANSPORT_PRIMARY&EVER_EVALUATED&IS_UNMETERED&EVER_VALIDATED&IS_VALIDATED ; KeepConnected : 0)  nc{[ Transports: WIFI Capabilities: NOT_METERED&INTERNET&NOT_RESTRICTED&TRUSTED&NOT_VPN&VALIDATED&NOT_ROAMING&FOREGROUND LinkUpBandwidth>=12000Kbps ]}  factorySerialNumber=6}
      NetworkRequest [ LISTEN id=16, [ Capabilities: INTERNET&NOT_RESTRICTED&TRUSTED&VALIDATED&NOT_VCN_MANAGED Uid: 1000 ] ]`;

const AIRPLANE_MODE = `Active default network: none
      NetworkRequest [ LISTEN id=16, [ Capabilities: INTERNET&NOT_RESTRICTED&TRUSTED&VALIDATED&NOT_VCN_MANAGED Uid: 1000 ] ]`;

const UNVALIDATED_WIFI = `Active default network: 102
  NetworkAgentInfo{network{102}  ni{WIFI CONNECTED extra: } Score(Policies : EVER_VALIDATED ; KeepConnected : 0)  nc{[ Transports: WIFI Capabilities: NOT_METERED&INTERNET&NOT_RESTRICTED&TRUSTED&NOT_VPN&NOT_ROAMING ]}}`;

const CLEAN_PROBE: AndroidProbe = {
  lockVerify: NO_CREDENTIAL,
  lockscreenDisabled: "true\n",
  windowDump: windowPolicy(false),
  forceRtl: "null\n",
  fontScale: "1.0\n",
  locale: "en-US\n",
  connectivityDump: VALIDATED_WIFI,
  pingSucceeded: true,
};

describe("Android health decisions", () => {
  test("a fresh emulator needs nothing", () => {
    expect(androidFindings(CLEAN_PROBE)).toEqual([]);
  });

  test("reads the lock credential from locksettings verify", () => {
    expect(androidHasLockCredential(NO_CREDENTIAL)).toBe(false);
    expect(androidHasLockCredential(PIN_SET)).toBe(true);
  });

  test("a PIN hides the lock screen and keyguard findings it implies", () => {
    const probe = { ...CLEAN_PROBE, lockVerify: PIN_SET, lockscreenDisabled: "false", windowDump: windowPolicy(true) };
    expect(androidFindings(probe)).toEqual(["lock-credential"]);
  });

  test("an enabled lock screen and a showing keyguard are repairable findings", () => {
    expect(keyguardShowing(windowPolicy(true))).toBe(true);
    expect(keyguardShowing(windowPolicy(false))).toBe(false);
    expect(
      androidFindings({ ...CLEAN_PROBE, lockscreenDisabled: "false", windowDump: windowPolicy(true) }),
    ).toEqual(["lockscreen-enabled", "keyguard-showing"]);
  });

  test("only a network agent's VALIDATED capability counts, not a request for one", () => {
    expect(androidNetworkValidated(VALIDATED_WIFI)).toBe(true);
    expect(androidNetworkValidated(AIRPLANE_MODE)).toBe(false);
    expect(androidNetworkValidated(UNVALIDATED_WIFI)).toBe(false);
  });

  test("an unvalidated network still passes when ping answers", () => {
    expect(androidFindings({ ...CLEAN_PROBE, connectivityDump: UNVALIDATED_WIFI })).toEqual([]);
    expect(
      androidFindings({ ...CLEAN_PROBE, connectivityDump: AIRPLANE_MODE, pingSucceeded: false }),
    ).toEqual(["network"]);
  });

  test("flags forced RTL, a scaled font and another locale", () => {
    expect(fontScaleIsDefault("null")).toBe(true);
    expect(fontScaleIsDefault("1.0")).toBe(true);
    expect(fontScaleIsDefault("1.15")).toBe(false);
    expect(
      androidFindings({ ...CLEAN_PROBE, forceRtl: "1\n", fontScale: "1.15\n", locale: "ar-EG\n" }),
    ).toEqual(["force-rtl", "font-scale", "locale"]);
    expect(androidFindings({ ...CLEAN_PROBE, forceRtl: "0", locale: "" })).toEqual([]);
  });
});

type FakeAndroid = {
  credential: boolean;
  forceRtl: string;
  fontScale: string;
  locale: string;
  online: boolean;
  networkRepairs: boolean;
  appInstalled: boolean;
};

function fakeAndroid(overrides: Partial<FakeAndroid> = {}) {
  const device: FakeAndroid = {
    credential: false,
    forceRtl: "null",
    fontScale: "1.0",
    locale: "en-US",
    online: true,
    networkRepairs: true,
    appInstalled: true,
    ...overrides,
  };
  const commands: string[] = [];
  const shell = async (args: string[]): Promise<ShellResult> => {
    const command = args.join(" ");
    commands.push(command);
    if (command === "locksettings verify") return device.credential ? PIN_SET : NO_CREDENTIAL;
    if (command === "locksettings clear") return device.credential ? PIN_SET : ok("Lock credential cleared");
    if (command === "locksettings get-disabled") return ok("true");
    if (command === "dumpsys window policy") return ok(windowPolicy(false));
    if (command === "settings get global debug.force_rtl") return ok(device.forceRtl);
    if (command === "settings put global debug.force_rtl 0") device.forceRtl = "0";
    if (command === "settings get system font_scale") return ok(device.fontScale);
    if (command === "settings put system font_scale 1.0") device.fontScale = "1.0";
    if (command === "getprop persist.sys.locale") return ok(device.locale);
    if (command === "dumpsys connectivity") return ok(device.online ? VALIDATED_WIFI : AIRPLANE_MODE);
    if (command.startsWith("ping")) return device.online ? ok() : failed("connect: Network is unreachable", 2);
    if (command === "svc wifi enable" && device.networkRepairs) device.online = true;
    if (command === "pm path chat.example") {
      return device.appInstalled ? ok("package:/data/app/chat.example/base.apk") : failed("", 1);
    }
    if (command === "pm clear chat.example") return ok("Success");
    return ok();
  };
  return { device, commands, shell };
}

const noWait = async () => {};

describe("Android health check", () => {
  test("clears the app's data on a healthy device", async () => {
    const { commands, shell } = fakeAndroid();
    const report = await checkAndroidHealth(shell, "Pixel_API_36_Play", "chat.example", noWait);
    expect(report).toMatchObject({ healthy: true, causes: [], repaired: ["cleared app data of chat.example"] });
    expect(commands).toContain("pm clear chat.example");
  });

  test("skips clearing when the app is not installed", async () => {
    const { commands, shell } = fakeAndroid({ appInstalled: false });
    const report = await checkAndroidHealth(shell, "Pixel_API_36_Play", "chat.example", noWait);
    expect(report.healthy).toBe(true);
    expect(commands).not.toContain("pm clear chat.example");
  });

  test("repairs forced RTL and font scale", async () => {
    const { device, shell } = fakeAndroid({ forceRtl: "1", fontScale: "1.15" });
    const report = await checkAndroidHealth(shell, "Pixel_API_36_Play", "chat.example", noWait);
    expect(report.healthy).toBe(true);
    expect(report.repaired).toEqual([
      "fixed: global force-RTL debug flag on",
      "fixed: font scale 1.15 (expected 1.0)",
      "cleared app data of chat.example",
    ]);
    expect(device).toMatchObject({ forceRtl: "0", fontScale: "1.0" });
  });

  test("tries to clear an unknown PIN, then reports the device unhealthy without touching the app", async () => {
    const { commands, shell } = fakeAndroid({ credential: true });
    const report = await checkAndroidHealth(shell, "Pixel_API_36_Play", "chat.example", noWait);
    expect(report.healthy).toBe(false);
    expect(report.causes).toEqual([
      "lock-screen PIN/pattern/password set and its value is unknown (locksettings clear --old <credential>)",
    ]);
    expect(commands).toContain("locksettings clear");
    expect(commands).not.toContain("pm clear chat.example");
  });

  test("brings a disconnected network back", async () => {
    const { shell } = fakeAndroid({ online: false });
    const report = await checkAndroidHealth(shell, "Pixel_API_36_Play", "chat.example", noWait);
    expect(report.healthy).toBe(true);
    expect(report.repaired[0]).toStartWith("fixed: no network");
  });

  test("reports no network when it stays down after the retry", async () => {
    const { commands, shell } = fakeAndroid({ online: false, networkRepairs: false });
    const report = await checkAndroidHealth(shell, "Pixel_API_36_Play", "chat.example", noWait);
    expect(report.healthy).toBe(false);
    expect(report.causes).toEqual(["no network: no validated network and ping 8.8.8.8 failed"]);
    expect(commands.filter((command) => command === "svc wifi enable")).toHaveLength(1);
  });

  test("a locale it cannot set is a cause, not a repair", async () => {
    const { shell } = fakeAndroid({ locale: "pt-BR" });
    const report = await checkAndroidHealth(shell, "Pixel_API_36_Play", "chat.example", noWait);
    expect(report.healthy).toBe(false);
    expect(report.causes[0]).toStartWith("system locale pt-BR");
  });
});

const LANGUAGES_EN = '(\n    "en-US"\n)\n';
const LANGUAGES_AR = '(\n    "ar-US",\n    "en-US"\n)\n';

describe("iOS health decisions", () => {
  test("reads the first preferred language", () => {
    expect(firstAppleLanguage(LANGUAGES_EN)).toBe("en-US");
    expect(firstAppleLanguage(LANGUAGES_AR)).toBe("ar-US");
    expect(firstAppleLanguage("(\n    en\n)")).toBe("en");
  });

  test("unset defaults are the simulator's en-US defaults", () => {
    const missing = failed("The domain/default pair of (kCFPreferencesAnyApplication, AppleLanguages) does not exist", 1);
    expect(
      iosFindings({ languages: missing, locale: missing, forceRtl: missing, contentSize: "large\n" }),
    ).toEqual([]);
  });

  test("flags another language, region, forced RTL and a larger content size", () => {
    expect(
      iosFindings({
        languages: ok(LANGUAGES_AR),
        locale: ok("ar_EG\n"),
        forceRtl: ok("1\n"),
        contentSize: "accessibility-large\n",
      }),
    ).toEqual(["language", "locale", "force-rtl", "content-size"]);
  });

  test("parses App Group containers", () => {
    expect(
      appGroupContainers(
        "group.chat.example\t/Users/me/Library/Developer/CoreSimulator/Devices/X/data/Containers/Shared/AppGroup/ABC\n",
      ),
    ).toEqual(["/Users/me/Library/Developer/CoreSimulator/Devices/X/data/Containers/Shared/AppGroup/ABC"]);
    expect(appGroupContainers("")).toEqual([]);
  });
});

describe("iOS health check", () => {
  test("repairs language and content size, uninstalls the app and empties its App Groups", async () => {
    const groupDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-group-"));
    fs.writeFileSync(path.join(groupDirectory, "mmkv.default"), "signed-in user");
    const settings = { languages: LANGUAGES_AR, contentSize: "extra-large" };
    const commands: string[] = [];
    const xcrun = async (args: string[]): Promise<ShellResult> => {
      const command = args.join(" ");
      commands.push(command);
      if (command.endsWith("defaults read -g AppleLanguages")) return ok(settings.languages);
      if (command.includes("defaults write -g AppleLanguages")) settings.languages = LANGUAGES_EN;
      if (command.endsWith("defaults read -g AppleLocale")) return ok("en_US");
      if (command.endsWith("NSForceRightToLeftWritingDirection")) return failed("", 1);
      if (command === "simctl ui UDID content_size") return ok(settings.contentSize);
      if (command === "simctl ui UDID content_size large") settings.contentSize = "large";
      if (command === "simctl get_app_container UDID chat.example groups") {
        return ok(`group.chat.example\t${groupDirectory}\n`);
      }
      return ok();
    };
    const report = await checkIosHealth(xcrun, "UDID", "chat.example");
    expect(report.healthy).toBe(true);
    expect(report.repaired).toEqual([
      "fixed: language ar-US (expected en-US)",
      "fixed: content size extra-large (expected large)",
      "uninstalled chat.example and emptied its App Group containers",
    ]);
    expect(commands).toContain("simctl uninstall UDID chat.example");
    expect(fs.readdirSync(groupDirectory)).toEqual([]);
  });
});

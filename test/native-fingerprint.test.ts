import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

const fingerprint = require("../src/native-fingerprint.cjs") as {
  calculateNativeFingerprint: (input: { projectRoot: string; platform: string }) => string;
  nativeInputEntries: (projectRoot: string, platform: string) => { key: string }[];
};

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function writeFile(root: string, relative: string, contents: string) {
  fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  fs.writeFileSync(path.join(root, relative), contents);
}

function projectWithLocalModule(manifest: Record<string, unknown> = {}, modulesDirectory = "modules") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "simfleet-fingerprint-"));
  temporaryRoots.push(root);
  writeFile(root, "package.json", JSON.stringify({ name: "app", ...manifest }));
  writeFile(root, "android/app/build.gradle", "apply plugin: 'com.android.application'");
  const module = `${modulesDirectory}/paste-input`;
  writeFile(root, `${module}/expo-module.config.json`, '{"platforms":["android"]}');
  writeFile(root, `${module}/index.ts`, "export {};");
  writeFile(root, `${module}/src/PasteInput.tsx`, "export const PasteInput = null;");
  writeFile(root, `${module}/android/build.gradle`, "apply plugin: 'kotlin-android'");
  writeFile(
    root,
    `${module}/android/src/main/java/chat/rocket/pasteinput/PasteInputView.kt`,
    "class PasteInputView",
  );
  writeFile(root, `${module}/android/build/generated/Output.kt`, "class Output");
  return { root, module };
}

const androidFingerprint = (root: string) =>
  fingerprint.calculateNativeFingerprint({ projectRoot: root, platform: "android" });

describe("native fingerprint of Expo local modules", () => {
  test("changes when a Kotlin file in a local module changes", () => {
    const { root, module } = projectWithLocalModule();
    const before = androidFingerprint(root);
    writeFile(
      root,
      `${module}/android/src/main/java/chat/rocket/pasteinput/PasteInputView.kt`,
      'class PasteInputView { val probe = "edited" }',
    );
    expect(androidFingerprint(root)).not.toBe(before);
  });

  test("changes when a local module's Expo config changes", () => {
    const { root, module } = projectWithLocalModule();
    const before = androidFingerprint(root);
    writeFile(root, `${module}/expo-module.config.json`, '{"platforms":["android","apple"]}');
    expect(androidFingerprint(root)).not.toBe(before);
  });

  test("ignores the local module's JavaScript and build output", () => {
    const { root, module } = projectWithLocalModule();
    const before = androidFingerprint(root);
    writeFile(root, `${module}/src/PasteInput.tsx`, "export const PasteInput = 1;");
    writeFile(root, `${module}/index.ts`, "export const edited = true;");
    writeFile(root, `${module}/android/build/generated/Output.kt`, "class Output { }");
    expect(androidFingerprint(root)).toBe(before);
  });

  test("follows a custom nativeModulesDir", () => {
    const { root, module } = projectWithLocalModule(
      { expo: { autolinking: { nativeModulesDir: "./native-modules" } } },
      "native-modules",
    );
    const keys = fingerprint.nativeInputEntries(root, "android").map((entry) => entry.key);
    expect(keys).toContain(`${module}/android/src/main/java/chat/rocket/pasteinput/PasteInputView.kt`);
  });

  test("never reads a modules directory outside the project", () => {
    const { root } = projectWithLocalModule({
      expo: { autolinking: { nativeModulesDir: "../elsewhere" } },
    });
    const keys = fingerprint.nativeInputEntries(root, "android").map((entry) => entry.key);
    expect(keys.some((key) => key.startsWith("..") || key.startsWith("modules/"))).toBe(false);
  });
});

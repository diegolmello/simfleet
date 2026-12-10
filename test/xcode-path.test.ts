import { describe, expect, test } from "bun:test";
import os from "node:os";
import { xcodeDeveloperDirectory } from "../src/config";

describe("pinned Xcode path", () => {
  test("points DEVELOPER_DIR inside an Xcode.app bundle", () => {
    expect(xcodeDeveloperDirectory("/Applications/Xcode-26.2.app", "/repo")).toBe(
      "/Applications/Xcode-26.2.app/Contents/Developer",
    );
  });

  test("keeps a Developer directory as it is and resolves home and relative paths", () => {
    expect(xcodeDeveloperDirectory("/Applications/Xcode.app/Contents/Developer", "/repo")).toBe(
      "/Applications/Xcode.app/Contents/Developer",
    );
    expect(xcodeDeveloperDirectory("~/Xcode.app", "/repo")).toBe(`${os.homedir()}/Xcode.app/Contents/Developer`);
    expect(xcodeDeveloperDirectory("tools/Xcode.app", "/repo")).toBe("/repo/tools/Xcode.app/Contents/Developer");
  });
});

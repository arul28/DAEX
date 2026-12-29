import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isAlreadyPublished, latestSdkMajors, normalizeExpoGoArchive, objectKey, releaseOf, withVersion } from "../scripts/publish-expo-go.mjs";

let folder: string;
let app: string;

/** The app's files as Expo's archive has them: at its top, with no `.app` folder. */
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "ade-expo-go-test-"));
  app = path.join(folder, "app");
  fs.mkdirSync(path.join(app, "Frameworks"), { recursive: true });
  fs.writeFileSync(path.join(app, "Info.plist"), "<plist><string>host.exp.Exponent</string></plist>", { mode: 0o600 });
  fs.writeFileSync(path.join(app, "Expo Go"), Buffer.from("cffaedfe00000000", "hex"), { mode: 0o755 });
  fs.writeFileSync(path.join(app, "Frameworks", "Real"), "library");
  fs.writeFileSync(path.join(app, "._junk"), "junk");
  fs.symlinkSync("Real", path.join(app, "Frameworks", "Current"));
});
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

let made = 0;
const pack = async () => {
  const workDir = path.join(folder, `work-${made += 1}`);
  fs.mkdirSync(workDir);
  const archive = path.join(workDir, "in.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", app, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return normalizeExpoGoArchive({ archive, workDir });
};

describe("publish-expo-go", () => {
  it("packs one .app folder, with its executable bits and inner links, the same each time", async () => {
    const file = await pack();
    const out = path.join(folder, "out");
    fs.mkdirSync(out);
    execFileSync("unzip", ["-q", file.file, "-d", out]);
    expect(fs.readdirSync(out)).toEqual(["Expo Go.app"]);
    const root = path.join(out, "Expo Go.app");
    expect(fs.readdirSync(root).sort()).toEqual(["Expo Go", "Frameworks", "Info.plist"]);
    expect(fs.statSync(path.join(root, "Expo Go")).mode & 0o111).toBe(0o111);
    expect(fs.statSync(path.join(root, "Info.plist")).mode & 0o111).toBe(0);
    expect(fs.readlinkSync(path.join(root, "Frameworks", "Current"))).toBe("Real");
    expect((await pack()).sha256).toBe(file.sha256);
  });

  it.each([
    { name: "a link to a file outside", target: "../../../etc/hosts" },
    { name: "an absolute link", target: "/etc/hosts" },
  ])("refuses $name", async ({ target }) => {
    fs.symlinkSync(target, path.join(app, "Frameworks", "Out"));
    await expect(pack()).rejects.toThrow("links outside the app");
  });

  it("refuses an archive that is not Expo Go", async () => {
    fs.writeFileSync(path.join(app, "Info.plist"), "<plist><string>com.example.app</string></plist>");
    await expect(pack()).rejects.toThrow("not Expo Go");
  });

  it("names the official client of the SDK and never changes a published version", () => {
    const release = releaseOf({ data: { sdkVersions: { "58.0.0": { iosClientUrl: "https://expo.test/a.tar.gz", iosClientVersion: "58.0.9" } } } }, 58);
    expect(release).toEqual({ sdkMajor: 58, clientVersion: "58.0.9", url: "https://expo.test/a.tar.gz" });
    expect(() => releaseOf({ data: { sdkVersions: {} } }, 59)).toThrow("names no iOS Simulator client");
    const file = { sha256: "a".repeat(64), size: 7 };
    const manifest = withVersion(null, release, file, "2026-12-29T00:00:00.000Z");
    expect(objectKey(58, manifest.latest, file.sha256)).toBe(`expo-go/ios/58/58.0.9/${file.sha256}.app.zip`);
    expect(Object.keys(withVersion(manifest, { sdkMajor: 58, clientVersion: "58.0.10" }, file, "later").versions)).toEqual(["58.0.9", "58.0.10"]);
    expect(() => withVersion(manifest, release, { sha256: "b".repeat(64), size: 7 }, "later")).toThrow("other content");
    expect(isAlreadyPublished(manifest, release)).toBe(true);
    expect(isAlreadyPublished({ ...manifest, versions: { [release.clientVersion]: { sha256: "z".repeat(64), size: 7, publishedAt: "t" } } }, release)).toBe(false);
    expect(isAlreadyPublished({ ...manifest, versions: { [release.clientVersion]: { sha256: file.sha256, size: 0, publishedAt: "t" } } }, release)).toBe(false);
    expect(isAlreadyPublished(manifest, { sdkMajor: 58, clientVersion: "58.0.10" })).toBe(false);
    expect(isAlreadyPublished(null, release)).toBe(false);
  });

  it("picks the newest SDK majors that publish an iOS Simulator client", () => {
    const body = {
      data: {
        sdkVersions: {
          "54.0.0": { iosClientUrl: "https://expo.test/54.tar.gz", iosClientVersion: "54.0.7" },
          "59.0.0": { iosClientUrl: "https://expo.test/59.tar.gz", iosClientVersion: "59.0.3" },
          "58.0.0": { iosClientUrl: "https://expo.test/58.tar.gz", iosClientVersion: "58.0.9" },
          "60.0.0": { iosClientUrl: "https://expo.test/60.tar.gz" }, // missing version
          "57.0.0": { iosClientUrl: "https://expo.test/57.tar.gz", iosClientVersion: "57.0.9" },
          "56.0.0": { iosClientUrl: "http://insecure.test/56.tar.gz", iosClientVersion: "56.0.4" },
          "UNVERSIONED": { iosClientUrl: "https://expo.test/u.tar.gz", iosClientVersion: "1.0.0" },
        },
      },
    };
    expect(latestSdkMajors(body, 3)).toEqual([59, 58, 57]);
  });
});

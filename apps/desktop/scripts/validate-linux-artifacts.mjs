import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { assertSystemLibraryCeiling } from "./linux-system-library-ceiling.mjs";
import { createPackagedTreeAssertions, findNodePtyAddon } from "./validate-packaged-tree.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const channel = (process.env.ADE_PACKAGE_CHANNEL || "").toLowerCase();
const suffix = channel === "alpha" || channel === "beta" ? `-${channel}` : "";
const release = path.join(root, `release${suffix}`);
const arch = process.arch;
if (process.platform !== "linux" || !["x64", "arm64"].includes(arch)) {
  throw new Error("Linux artifact validation requires a Linux x64 or arm64 host.");
}
const unpacked = path.join(release, arch === "arm64" ? "linux-arm64-unpacked" : "linux-unpacked");
const resources = path.join(unpacked, "resources");
const runtime = path.join(resources, "app.asar.unpacked");
const assertions = createPackagedTreeAssertions({ fail: (message) => { throw new Error(`[validate-linux-artifacts] ${message}`); } });
const required = [
  [path.join(unpacked, `ade-desktop${suffix}`), "desktop executable"],
  [path.join(unpacked, "chrome-sandbox"), "Chromium sandbox"],
  [path.join(resources, "app.asar"), "application archive"],
  [path.join(resources, "ade-cli/bin/ade"), "CLI wrapper"],
  [path.join(resources, "native/ade-desktop-driver"), "Linux desktop driver"],
  [path.join(resources, "whisper/transcribe-cli"), "transcription helper"],
  [path.join(resources, "voice/voice-glossary.json"), "voice glossary"],
  [path.join(resources, "android/scrcpy-server"), "scrcpy server"],
  [path.join(runtime, "vendor/crsqlite", `linux-${arch}`, "crsqlite.so"), "SQLite extension"],
];
for (const [file, description] of required) await assertions.assertPathExists(file, description);
// The second packaging pass builds `.deb` into `linux-unpacked`; `.deb` runs
// directly from `/opt/ADE` and must not bundle `resources/runtime/`.
await assertions.assertPathMissing(path.join(resources, "runtime"), "runtime sidecar directory in Linux deb package");
await assertions.assertBundledAgentSkills(path.join(resources, "agent-skills"));
await assertions.assertAsarEmbedsNoRuntimeFetchedToolPayload(path.join(resources, "app.asar"));
await assertions.assertAsarHasNoDevHarnessCode([path.join(resources, "app.asar")]);
const pty = path.join(runtime, "node_modules/node-pty");
if (!await findNodePtyAddon(pty, { prebuildDirNames: [`linux-${arch}`] })) throw new Error("[validate-linux-artifacts] Missing node-pty native addon");
// Linux uses forkpty, but ship an executable helper for node-pty payload parity.
await assertions.assertPathExists(path.join(pty, "build/Release/spawn-helper"), "node-pty spawn helper");
fs.accessSync(path.join(pty, "build/Release/spawn-helper"), fs.constants.X_OK);
for (const extension of ["AppImage", "deb"]) {
  if (!fs.readdirSync(release).some((name) => name.endsWith(`-linux-${arch}.${extension}`))) throw new Error(`[validate-linux-artifacts] Missing ${extension} artifact for ${arch}`);
}
// Verify the wrapper and the AppImage-only standalone runtime inside the final
// image: AppRun itself can inject a flag, so the packaged executable must
// remove it unless the user opted in, and `appImageRuntime.ts` materializes
// `resources/runtime/ade-linux-<arch>` + `.native.tar.gz` out of the AppImage.
const imageName = fs.readdirSync(release).find((name) => name.endsWith(`-linux-${arch}.AppImage`));
const feedName = arch === "x64" ? "latest-linux.yml" : `latest-linux-${arch}.yml`;
const feed = parseYaml(fs.readFileSync(path.join(release, feedName), "utf8"));
if (feed?.path !== imageName || !feed?.files?.some((file) => file.url === imageName && file.sha512)) {
  throw new Error(`[validate-linux-artifacts] ${feedName} does not identify the published AppImage`);
}
const scratch = fs.mkdtempSync(path.join(release, ".validate-appimage-"));
const runtimeNative = fs.mkdtempSync(path.join(release, ".validate-runtime-native-"));
try {
  const executable = `ade-desktop${suffix}`;
  const runtimeBinaryEntry = `resources/runtime/ade-linux-${arch}`;
  const runtimeArchiveEntry = `resources/runtime/ade-linux-${arch}.native.tar.gz`;
  // The AppImage is an earlier packaging pass than `linux-unpacked`, so its app
  // archive is its own. The few dist files kept beside the archive are read
  // through it, so they come out too, by name; both passes unpack the same ones.
  const appArchiveEntry = "resources/app.asar";
  const unpackedDistEntries = fs.readdirSync(path.join(runtime, "dist"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(unpacked, path.join(entry.parentPath, entry.name)));
  for (const entry of ["AppRun", executable, runtimeBinaryEntry, runtimeArchiveEntry, appArchiveEntry, ...unpackedDistEntries]) {
    const extract = spawnSync(path.join(release, imageName), ["--appimage-extract", entry], { cwd: scratch, encoding: "utf8" });
    if (extract.error || extract.status !== 0) throw new Error(`Cannot inspect AppImage ${entry}: ${extract.error?.message || extract.stderr}`);
  }
  const launcher = fs.readFileSync(path.join(scratch, "squashfs-root", "AppRun"), "utf8");
  const wrapper = fs.readFileSync(path.join(scratch, "squashfs-root", executable));
  if (!launcher.includes(`BIN="$APPDIR/${executable}"`) || !wrapper.equals(fs.readFileSync(path.join(root, "scripts/linux-appimage-launcher.sh")))) {
    throw new Error("AppImage does not route through the sandbox launcher");
  }
  await assertions.assertAsarHasNoDevHarnessCode([path.join(scratch, "squashfs-root", appArchiveEntry)]);
  const extractedBinary = path.join(scratch, "squashfs-root", runtimeBinaryEntry);
  const extractedArchive = path.join(scratch, "squashfs-root", runtimeArchiveEntry);
  await assertions.assertPathExists(extractedBinary, "AppImage runtime binary");
  fs.accessSync(extractedBinary, fs.constants.X_OK);
  await assertions.assertPathExists(extractedArchive, "AppImage runtime native archive");
  // The brain unpacks this archive at runtime, so the check has to look inside it,
  // and the extracted standalone runtime binary must stay under the same glibc ceiling.
  const unpack = spawnSync("tar", ["-xzf", extractedArchive, "-C", runtimeNative], { encoding: "utf8" });
  if (unpack.error || unpack.status !== 0) throw new Error(`[validate-linux-artifacts] Cannot unpack the runtime native archive: ${unpack.error?.message || unpack.stderr}`);
  assertSystemLibraryCeiling([unpacked, runtimeNative, path.dirname(extractedBinary)]);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.rmSync(runtimeNative, { recursive: true, force: true });
}
console.log(`[validate-linux-artifacts] Validated ${arch} packaged tree and artifacts`);

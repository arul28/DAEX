// Fails when apps/desktop/node_modules lacks a package the desktop app needs on
// a target, optional native builds included. The desktop packaging jobs run it
// before electron-builder, whose `allowMissingDependencies: false` only catches
// required packages.
//
// It is here, not in apps/desktop/scripts, because every file there counts
// toward the shell's hash, and a changed hash turns a small update into a full
// download.
//
//   node scripts/release-tools/check-desktop-packages.mjs [--target darwin-x64]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectRuntimePackages, currentTarget, validateTarget } from "../../apps/ade-cli/scripts/package-native-deps.mjs";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "apps", "desktop");
const flag = process.argv.indexOf("--target");
const target = flag === -1 ? currentTarget() : process.argv[flag + 1] ?? "";
try {
  validateTarget(target);
  const packages = await collectRuntimePackages(target, desktopRoot);
  console.log(`[check-desktop-packages] ${packages.length} packages for ${target} are installed`);
} catch (error) {
  console.error(`[check-desktop-packages] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

/**
 * An Expo app's Release build when only its JavaScript changed.
 *
 * Every Release build of an Expo app leaves a copy of its app (the shell) in a
 * path cache of the runner, named by the build's identity and native code
 * (`shellCache`). A later build with the same native code takes the shell,
 * bundles the new JavaScript with the project's own Expo CLI
 * (`export:embed`), puts it in place of the old and signs the app again.
 *
 * The repack is a step of its own that always runs: Revyl's own fingerprint
 * match would skip a build step, and the app would keep its old JavaScript.
 * The step never fails the build. When anything is not as expected, it says
 * why, and the full compile in the next step runs (`REPACKED`).
 *
 * The scripts run in the runner's zsh or an older bash: every command is
 * spelled out, and a list is never kept in one variable.
 */

/** Where the shell is kept between builds, from the upload's top. */
const SHELL_FOLDER = "build/ade-shell";
/** Written by the repack when the app is ready, and read by the compile step after it. */
const REPACKED = "$ROOT/build/ade-repacked";

/** The path cache that holds one shell. `identity` is the build's whole identity (`BuildCacheIdentity.cacheKey`), so two schemes or Xcodes never trade shells. */
export const shellCache = (identity: string, native: string): { key: string; paths: string[] } => ({ key: `shell-${identity.slice(0, 32)}-${native.slice(0, 40)}`, paths: [SHELL_FOLDER] });

/** After a Release compile: the one app it made is kept as the shell. More than one app is ambiguous, so none is kept. */
export const saveShellSteps = (configuration: string): string[] => [
  `P="$ROOT/build/Build/Products/${configuration}-iphonesimulator"`,
  `rm -rf "$ROOT/${SHELL_FOLDER}"`,
  `if [ "$(find "$P" -maxdepth 1 -name '*.app' | wc -l | tr -d ' ')" = 1 ]; then mkdir -p "$ROOT/${SHELL_FOLDER}"; cp -R "$(find "$P" -maxdepth 1 -name '*.app')" "$ROOT/${SHELL_FOLDER}/" || rm -rf "$ROOT/${SHELL_FOLDER}"; fi`,
];

/** The compile step's start in a repack build: nothing to do when the repack made the app. */
export const SKIP_WHEN_REPACKED = [`if [ -f "${REPACKED}" ]; then echo "DAEX: the app has its new JavaScript; no compile is needed."; exit 0; fi`];

/**
 * The repack, from the app's folder with its packages installed. `$ROOT` is
 * the upload's top and `$APP` the app's folder. It runs in a subshell, and
 * each command that may fail ends it by itself: `set -e` is off inside an `if`.
 */
export function repackSteps(configuration: string): string[] {
  return [
    "export CI=1 NODE_ENV=production",
    `rm -f "${REPACKED}"`,
    `P="$ROOT/build/Build/Products/${configuration}-iphonesimulator"`,
    'W="$ROOT/build/ade-repack"',
    "stop() { echo \"DAEX: $1; compiling the whole app instead.\"; exit 1; }",
    "if (",
    `  S=$(find "$ROOT/${SHELL_FOLDER}" -maxdepth 1 -name '*.app' 2>/dev/null | head -n 1)`,
    '  if [ -z "$S" ] || [ ! -s "$S/main.jsbundle" ]; then stop "the saved app is not on this runner"; fi',
    // An app with updates or a compiled asset catalog describes its JavaScript's files elsewhere too.
    '  if [ -n "$(find "$S" -maxdepth 2 -name app.manifest | head -n 1)" ]; then stop "the app lists its own files for updates"; fi',
    '  if [ -d "$S/RNAssets.bundle" ]; then stop "the app compiles its images"; fi',
    // A committed ios/ may add its own `assets` folder, which must stay.
    "  if [ -n \"$(find ios -maxdepth 3 -type d -name assets -not -path '*/Pods/*' 2>/dev/null | head -n 1)\" ]; then stop \"the iOS project has an assets folder of its own\"; fi",
    '  rm -rf "$W"; mkdir -p "$W/out" || exit 1',
    "  ENTRY=$(node -e \"require('expo/scripts/resolveAppEntry')\" \"$APP\" ios absolute | tail -n 1)",
    '  if [ ! -f "$ENTRY" ]; then stop "the app has no entry file"; fi',
    "  CLI=$(node --print \"require.resolve('@expo/cli', { paths: [require.resolve('expo/package.json')] })\")",
    '  if [ ! -f "$CLI" ]; then stop "the project has no Expo CLI"; fi',
    // Hermes: the new bundle must be the same bytecode as the shell's engine reads.
    "  mark() { od -An -tx1 -N 12 \"$1\" | tr -d ' \\n'; }",
    '  OLD=$(mark "$S/main.jsbundle")',
    '  case "$OLD" in c61fbc03c103191f*) HERMES=1 ;; *) HERMES= ;; esac',
    '  echo "DAEX: only the JavaScript changed; bundling it."',
    '  if [ -n "$HERMES" ]; then node "$CLI" export:embed --entry-file "$ENTRY" --platform ios --dev false --minify false --reset-cache --bundle-output "$W/main.jsbundle" --assets-dest "$W/out" || stop "the bundle failed"',
    '  else node "$CLI" export:embed --entry-file "$ENTRY" --platform ios --dev false --reset-cache --bundle-output "$W/main.jsbundle" --assets-dest "$W/out" || stop "the bundle failed"; fi',
    '  if [ ! -s "$W/main.jsbundle" ]; then stop "the bundle is empty"; fi',
    '  if [ -n "$HERMES" ]; then',
    "    RN=$(node --print \"require('path').dirname(require.resolve('react-native/package.json'))\")",
    "    HC=$(node --print \"require('path').join(require('path').dirname(require.resolve('hermes-compiler/package.json', { paths: ['$RN'] })), 'hermesc/osx-bin/hermesc')\" 2>/dev/null)",
    '    for C in "$APP/ios/Pods/hermes-engine/destroot/bin/hermesc" "$RN/sdks/hermesc/osx-bin/hermesc" "$HC"; do',
    '      if [ ! -f "$W/out/main.jsbundle" ] && [ -x "$C" ] && "$C" -emit-binary -max-diagnostic-width=80 -O -out "$W/try" "$W/main.jsbundle"; then',
    '        if [ "$(mark "$W/try")" = "$OLD" ]; then mv "$W/try" "$W/out/main.jsbundle"; fi',
    "      fi",
    "    done",
    '    if [ ! -f "$W/out/main.jsbundle" ]; then stop "no Hermes compiler here matches the saved app"; fi',
    '  else cp "$W/main.jsbundle" "$W/out/main.jsbundle" || exit 1; fi',
    // The old bundle's files go first, so nothing stale stays. The rest of the app is as it was compiled.
    '  A="$P/$(basename "$S")"',
    '  rm -rf "$P"; mkdir -p "$P" && cp -R "$S" "$A" || exit 1',
    '  rm -rf "$A/main.jsbundle" "$A/assets" "$A/www.bundle"',
    '  cp -R "$W/out/." "$A/" || exit 1',
    '  codesign --force --sign - --timestamp=none --preserve-metadata=identifier,entitlements,flags "$A" && codesign --verify "$A" || stop "the app could not be signed"',
    `); then echo done > "${REPACKED}"; echo "DAEX: put the new JavaScript in the saved app."; else rm -rf "$P"; fi`,
  ];
}

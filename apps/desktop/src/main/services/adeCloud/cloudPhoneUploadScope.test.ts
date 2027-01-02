import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cloudPhoneCacheKey, cloudPhoneProjectName, planProject, prepareNomacDeltaSync, type ProjectFiles } from "./cloudPhonePack";
import { resolveUploadScope, type UploadScope } from "./cloudPhoneUploadScope";

/**
 * A narrowed upload must build as the whole project would: every file the app
 * uses goes up at its own path, and anything that can't be followed for
 * certain sends the whole project. Real files, no git, unless a test needs it.
 */
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    const full = path.join(root, ...name.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
}

/** A project on disk and its listing. `links`: symlinks as a Windows checkout without them has them there, real ones elsewhere. */
function tree(files: Record<string, string>, links: Record<string, string> = {}): { root: string; project: ProjectFiles } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-scope-"));
  dirs.push(root);
  write(root, files);
  for (const [name, target] of Object.entries(links)) {
    if (process.platform === "win32") write(root, { [name]: target });
    else {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.symlinkSync(target, path.join(root, name));
    }
  }
  const names = [...Object.keys(files), ...Object.keys(links)];
  return {
    root,
    project: {
      files: names,
      stats: new Map(names.map((name) => [name, { size: 1, mtimeMs: 1 }])),
      lf: new Set(names.slice(0, 1)),
      modes: new Map(Object.keys(links).map((name) => [name, "120000"])),
      links: new Set(process.platform === "win32" ? [] : Object.keys(links)),
    },
  };
}

type Pbx = { files?: string[]; settings?: Record<string, string>; script?: string; inputs?: string[]; lists?: string[]; extra?: string };

/** An Xcode project file with file references, build settings and one build phase. */
function pbxproj({ files = [], settings = {}, script, inputs = [], lists = [], extra = "" }: Pbx): string {
  const q = (text: string) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
  return `// !$*UTF8*$!
{
  archiveVersion = 1;
  objects = {
    P1 = { isa = PBXProject; mainGroup = G1; projectDirPath = ""; projectRoot = ""; };
    G1 = { isa = PBXGroup; children = ( ${files.map((_, index) => `F${index} /* a file */,`).join(" ")} ); sourceTree = "<group>"; };
    ${files.map((file, index) => `F${index} = {isa = PBXFileReference; path = ${q(file)}; sourceTree = "<group>"; };`).join("\n    ")}
    C1 = { isa = XCBuildConfiguration; name = Debug; buildSettings = { ${Object.entries(settings).map(([name, value]) => `${q(name)} = ${q(value)};`).join(" ")} }; };
    ${script === undefined && !inputs.length && !lists.length ? "" : `S1 = { isa = PBXShellScriptBuildPhase; inputPaths = ( ${inputs.map((one) => `${q(one)},`).join(" ")} ); inputFileListPaths = ( ${lists.map((one) => `${q(one)},`).join(" ")} ); shellPath = /bin/sh; shellScript = ${q(script ?? "")}; };`}
    ${extra}
  };
  rootObject = P1;
}
`;
}

const PROJECT = "apps/ios/App.xcodeproj/project.pbxproj";
/** Another app of the repository, in every fixture: it must stay behind. */
const UNRELATED = { "apps/web/index.ts": "", "apps/web/package.json": '{"name":"web"}', "README.md": "" };

async function scopeOf(files: Record<string, string>, options: { sub?: string; expo?: boolean; links?: Record<string, string> } = {}): Promise<UploadScope> {
  const { root, project } = tree({ ...UNRELATED, ...files }, options.links);
  return resolveUploadScope(root, project, { sub: options.sub ?? "apps/ios", expo: options.expo ?? false }, "github.com/acme/mono#");
}

/** The files outside the app's folder that go up with it. */
async function outside(files: Record<string, string>, options: Parameters<typeof scopeOf>[1] = {}): Promise<string[]> {
  const scope = await scopeOf(files, options);
  expect(scope.fallbackReason).toBeUndefined();
  expect(scope.mode).toBe("narrow-v1");
  const app = `${options.sub ?? "apps/ios"}/`;
  for (const name of Object.keys(files)) if (name.startsWith(app)) expect(scope.files.files).toContain(name);
  return scope.files.files.filter((file) => !file.startsWith(app)).sort();
}

const DAEX_PHASE = `set -eu
source_plist="\${SRCROOT}/\${INFOPLIST_FILE}"
plist_token=$(/usr/libexec/PlistBuddy -c 'Print :Token' "$source_plist" 2>/dev/null || true)
token_placeholder='$'"(APP_TOKEN)"
if [ "$plist_token" = "$token_placeholder" ]; then
  token="\${APP_TOKEN:-}"
else
  token="$plist_token"
fi
printf '%s\\n' "$token" | /bin/sh "\${SRCROOT}/../../scripts/validate-token.sh" --stdin
`;

describe("resolveUploadScope: what an app uses goes up at its own path", () => {
  it("keeps DAEX's shape: a file reference and a script outside the app, filtered with their details", async () => {
    const files = {
      [PROJECT]: pbxproj({
        files: ["App.swift", "../desktop/src/shared/toolLogos.json"],
        settings: { INFOPLIST_FILE: "App/Info.plist" },
        script: DAEX_PHASE,
        inputs: ["$(SRCROOT)/$(INFOPLIST_FILE)", "$(SRCROOT)/../../scripts/validate-token.sh"],
      }),
      "apps/ios/App.swift": 'func check(file: StaticString = #filePath) {}\n',
      "apps/ios/App/Info.plist": "<plist/>",
      "apps/desktop/src/shared/toolLogos.json": "{}",
      "apps/desktop/src/main.ts": "",
      "scripts/validate-token.sh": '#!/bin/sh\n. "$(cd "$(dirname "$0")" && pwd)/lib/common.sh"\ncase "$1" in *..*|""|*/*) exit 1 ;; esac\ncase "$2" in\n  https://*) ;;\n  a/b|(c/d) case "$3" in x/y) cat "$(dirname "$0")/named.txt" ;; esac ;;\n  *) exit 1\nesac\ncat "$(dirname "$0")/after.txt"\n',
      "scripts/lib/common.sh": "x=1\n",
      "scripts/named.txt": "",
      "scripts/after.txt": "",
      "scripts/release.sh": "",
      "package.json": "{}",
      "package-lock.json": "{}",
    };
    expect(await outside(files)).toEqual(["apps/desktop/src/shared/toolLogos.json", "package-lock.json", "package.json", "scripts/after.txt", "scripts/lib/common.sh", "scripts/named.txt", "scripts/validate-token.sh"]);
    const { files: kept } = await scopeOf(files);
    expect([...kept.stats.keys()].sort()).toEqual([...kept.files].sort());
    expect([...kept.lf, ...kept.modes.keys()].every((file) => kept.files.includes(file))).toBe(true);
  });

  it.each<{ name: string; files: Record<string, string>; links?: Record<string, string>; expected: string[] }>([
    {
      name: "a group's folder, a file by SOURCE_ROOT, and a case that a Mac doesn't tell apart",
      files: {
        [PROJECT]: pbxproj({
          extra: `P2 = { isa = PBXGroup; path = ../Shared; sourceTree = "<group>"; children = ( X1, X2 ); };
            X1 = { isa = PBXFileReference; path = Model.swift; sourceTree = "<group>"; };
            X2 = { isa = PBXFileReference; path = ../Other/logo.png; sourceTree = SOURCE_ROOT; };`,
        }).replace("children = (  );", "children = ( P2, );"),
        "apps/shared/Model.swift": "",
        "apps/shared/Unused.swift": "",
        "apps/Other/logo.png": "",
      },
      expected: ["apps/Other/logo.png", "apps/shared/Model.swift"],
    },
    {
      name: "a synchronized folder, whole",
      files: { [PROJECT]: pbxproj({ extra: 'R1 = { isa = PBXFileSystemSynchronizedRootGroup; path = ../kit; sourceTree = "<group>"; };' }), "apps/kit/a/b.swift": "", "apps/kit/c.swift": "" },
      expected: ["apps/kit/a/b.swift", "apps/kit/c.swift"],
    },
    {
      name: "another Xcode project's folder and what that one uses",
      files: {
        [PROJECT]: pbxproj({ files: ["../../libs/Core/Core.xcodeproj"] }),
        "libs/Core/Core.xcodeproj/project.pbxproj": pbxproj({ files: ["../Base/Base.swift"] }),
        "libs/Core/Unlisted.h": "",
        "libs/Base/Base.swift": "",
        "libs/Base/Other.swift": "",
      },
      expected: ["libs/Base/Base.swift", "libs/Core/Core.xcodeproj/project.pbxproj", "libs/Core/Unlisted.h"],
    },
    {
      name: "build settings: a path with a space, search folders, flags, and a setting that names another",
      files: {
        [PROJECT]: pbxproj({
          settings: {
            INFOPLIST_FILE: "../My Shared/Info.plist",
            SHARED: "vendor",
            HEADER_SEARCH_PATHS: "$(inherited) $(SRCROOT)/../../$(SHARED)/include/**",
            OTHER_SWIFT_FLAGS: "-Xcc -fmodule-map-file=../../maps/$(CONFIGURATION).modulemap -DDEBUG",
            LD_RUNPATH_SEARCH_PATHS: "@executable_path/../../Frameworks",
            PRODUCT_NAME: "$(TARGET_NAME)",
          },
        }),
        "apps/ios/a.m": '#include "../deep/x.h"\n#import "beside.h"\n',
        "apps/My Shared/Info.plist": "",
        "vendor/include/x.h": "",
        "vendor/deep/unused.h": "",
        "maps/Debug.modulemap": "",
      },
      expected: ["apps/My Shared/Info.plist", "maps/Debug.modulemap", "vendor/include/x.h"],
    },
    {
      name: "an .xcconfig's includes and settings, and an .xcfilelist's lines",
      files: {
        [PROJECT]: pbxproj({ lists: ["$(SRCROOT)/inputs.xcfilelist"] }),
        "apps/ios/App.xcconfig": '#include? "../../config/Base.xcconfig"\nCODE_SIGN_ENTITLEMENTS = $(CONFIG_DIR)/App.entitlements // the app\'s\n',
        "apps/ios/inputs.xcfilelist": "# inputs\n$(SRCROOT)/../../data/seed.json\n${PODS_ROOT}/x\n",
        "config/Base.xcconfig": "CONFIG_DIR = $(SRCROOT)/../../signing\n",
        "config/Unused.xcconfig": "",
        "signing/App.entitlements": "",
        "data/seed.json": "",
      },
      expected: ["config/Base.xcconfig", "data/seed.json", "signing/App.entitlements"],
    },
    {
      name: "a workspace's projects in nested groups, and a scheme's script",
      files: {
        [PROJECT]: pbxproj({}),
        "apps/ios/App.xcworkspace/contents.xcworkspacedata": '<?xml version="1.0"?>\n<Workspace version = "1.0">\n<Group location = "group:../../libs" name = "Libs">\n<FileRef location = "group:UI/UI.xcodeproj"></FileRef>\n</Group>\n<FileRef location = "container:App.xcodeproj"/>\n</Workspace>\n',
        "apps/ios/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme": '<Scheme><ActionContent title = "Run" scriptText = "&quot;$SRCROOT/../../tools/pre.sh&quot;&#10;"></ActionContent></Scheme>',
        "libs/UI/UI.xcodeproj/project.pbxproj": pbxproj({}),
        "libs/Unused/a.swift": "",
        "tools/pre.sh": 'cat "$(dirname "$0")/pre.json"\n',
        "tools/pre.json": "",
        "tools/post.sh": "",
      },
      expected: ["libs/UI/UI.xcodeproj/project.pbxproj", "tools/pre.json", "tools/pre.sh"],
    },
    {
      name: "local Swift packages, one through another",
      files: {
        [PROJECT]: pbxproj({ extra: "L1 = { isa = XCLocalSwiftPackageReference; relativePath = ../../packages/Net; };" }),
        "packages/Net/Package.swift": 'let package = Package(name: "Net", dependencies: [.package(path: "../Log"), .package(url: "https://github.com/a/b", from: "1.0.0")], targets: [.target(name: "Net", path: "Sources", resources: [.process("r.json")])]) // "../Unused"\n',
        "packages/Net/Sources/r.json": "",
        "packages/Log/Package.swift": 'let package = Package(name: "Log")\n',
        "packages/Log/Sources/Log/Log.swift": "",
        "packages/Unused/Package.swift": "",
      },
      expected: ["packages/Log/Package.swift", "packages/Log/Sources/Log/Log.swift", "packages/Net/Package.swift", "packages/Net/Sources/r.json"],
    },
    {
      name: "a Podfile's local pods, helpers and the podspecs they have",
      files: {
        [PROJECT]: pbxproj({}),
        "apps/ios/Podfile": "require_relative '../../pods/helpers'\n# pod 'Old', :path => '../../pods/Old'\ntarget 'App' do\n  pod 'Kit', :path => '../../pods/Kit'\n  pod 'Sub', path: File.join(__dir__, '..', '..', 'pods', 'Sub')\n  post_install do |installer|\n    installer.pods_project.targets.each { |t| puts \"#{t.name}\" }\n  end\nend\n",
        "pods/helpers.rb": "VERSION = File.read(File.join(__dir__, 'version.txt'))\ndef ours\n  pod 'Extra', :path => '../../pods/Extra'\nend\n",
        "pods/version.txt": "",
        "pods/Extra/Extra.podspec": "",
        "pods/Kit/Kit.podspec": "Pod::Spec.new do |s|\n  s.version = '1.0'\n  s.source = { :git => \"https://x.test/#{s.name}.git\", :tag => \"v#{s.version}\" }\n  s.source_files = 'Sources/**/*.{h,m}', '../Common/*.h'\nend\n",
        "pods/Kit/Sources/a.m": "",
        "pods/Common/c.h": "",
        "pods/Sub/Sub.podspec": "Pod::Spec.new { |s| s.name = 'Sub' }\n",
        "pods/Old/Old.podspec": "",
      },
      expected: ["pods/Common/c.h", "pods/Extra/Extra.podspec", "pods/Kit/Kit.podspec", "pods/Kit/Sources/a.m", "pods/Sub/Sub.podspec", "pods/helpers.rb", "pods/version.txt"],
    },
    {
      name: "a Gemfile's local gems, in its own folder or above, and fastlane's plugins",
      files: {
        [PROJECT]: pbxproj({}),
        "Gemfile": "source 'https://rubygems.org'\nruby File.read('.ruby-version').strip\ngem 'fastlane', require: false\ngem 'tools', path: 'gems/tools'\nplugins_path = File.join(File.dirname(__FILE__), 'fastlane', 'Pluginfile')\neval_gemfile(plugins_path) if File.exist?(plugins_path)\n",
        "fastlane/Pluginfile": "gem 'plug', :path => '../gems/plug'\n",
        "fastlane/Fastfile": "",
        "gems/tools/tools.gemspec": "$LOAD_PATH.unshift File.expand_path('../lib', __FILE__)\n",
        "gems/plug/plug.gemspec": "",
        "gems/unused/unused.gemspec": "",
        "apps/ios/Gemfile": "gem 'cocoapods', '~> 1.16'\ngem 'near', :path => '../../gems/near'\n",
        "gems/near/near.gemspec": "",
      },
      expected: ["Gemfile", "fastlane/Pluginfile", "gems/near/near.gemspec", "gems/plug/plug.gemspec", "gems/tools/tools.gemspec"],
    },
    {
      name: "a lint config above the app, with what it names beside it but not what it leaves out",
      files: { [PROJECT]: pbxproj({}), ".swiftlint.yml": "child_config: lint/strict.yml\nexcluded:\n  - Generated\n", "lint/strict.yml": "baseline: baseline.json\n", "lint/baseline.json": "", "lint/unused.yml": "", "Generated/a.swift": "" },
      expected: [".swiftlint.yml", "lint/baseline.json", "lint/strict.yml"],
    },
    {
      name: "a lint config in the app whose shared one has an ordinary name",
      files: { [PROJECT]: pbxproj({}), "apps/ios/.swiftlint.yml": "parent_config: ../../lint/base.yml\n", "lint/base.yml": "child_config: more.yml\n", "lint/more.yml": "baseline: baseline.json\n", "lint/baseline.json": "", "lint/unused.yml": "" },
      expected: ["lint/base.yml", "lint/baseline.json", "lint/more.yml"],
    },
    {
      name: "an XcodeGen spec: its includes, sources, packages, settings and scripts",
      files: {
        "apps/ios/project.yml": "include:\n  - path: ../../gen/base.yml\ntargets:\n  App:\n    sources:\n      - App\n      - path: ../../shared/swift\n    settings:\n      base:\n        INFOPLIST_FILE: ../../plists/App.plist\n    preBuildScripts:\n      - script: cat ../../data/a.json\n",
        "gen/base.yml": "packages:\n  Core:\n    path: ../packages/Core\n",
        "gen/other.yml": "",
        "packages/Core/Package.swift": 'let package = Package(name: "Core")\n',
        "shared/swift/a.swift": "",
        "shared/kotlin/a.kt": "",
        "plists/App.plist": "",
        "data/a.json": "",
        "data/b.json": "",
      },
      expected: ["data/a.json", "gen/base.yml", "packages/Core/Package.swift", "plists/App.plist", "shared/swift/a.swift"],
    },
    {
      name: "a tool's config outside the app and a script's folder, with what is beside them",
      files: {
        [PROJECT]: pbxproj({ script: 'if which swiftgen >/dev/null; then\n  swiftgen config run --config ../../design/swiftgen.yml\nelse\n  echo "warning: $CI has no swiftgen in a/b"\nfi\npython3 ../../codegen/make.py --out "$DERIVED_FILE_DIR/x.swift"\nnode ../../js/gen.js' }),
        "design/swiftgen.yml": "input_dir: tokens\noutput_dir: ../apps/ios/Generated\n",
        "design/tokens/a.json": "",
        "design/unused.json": "",
        "codegen/make.py": "import helper\n",
        "codegen/helper.py": "",
        "js/gen.js": 'const seed = require("fs").readFileSync(__dirname + "/../seed/one.json");\n',
        "seed/one.json": "",
        "seed/two.json": "",
      },
      expected: ["codegen/helper.py", "codegen/make.py", "design/swiftgen.yml", "design/tokens/a.json", "js/gen.js", "seed/one.json"],
    },
    {
      name: "scripts by a glob, code by where it runs, and a JavaScript file's own folder",
      files: {
        [PROJECT]: pbxproj({ script: 'export PATH="/opt/homebrew/bin:$SRCROOT/../../bin:$PATH"\nsh child.sh\nfor f in ../../steps/*.sh; do . "$f"; done\nnode ../../js/gen.js\nnode scripts/pick.js\npython3 -m tools.make\npython3 -c "import helper"\nPYTHONPATH="$SRCROOT/../../py" python3 -m gen' }),
        "py/gen.py": "open('../shared/c.json')\n".replace("../shared/", ""),
        "apps/ios/tools/make.py": "from tools import more\n",
        "apps/ios/tools/more.py": "",
        "apps/ios/helper.py": "",
        "apps/ios/child.sh": "mytool\n",
        "bin/mytool": "#!/bin/sh\ncat ../../data/tool.json\n",
        "data/tool.json": "",
        "steps/a.sh": "cat ../../data/a.json\n",
        "steps/b.txt": "",
        "js/gen.js": 'const fs = require("fs");\nfs.readFileSync(require("path").join(__dirname, "seed.json"));\nfs.readFileSync("../shared/b.json");\n',
        "js/seed.json": "",
        "apps/ios/scripts/pick.js": "fs.readFileSync(path.resolve('../../shared/d.json'));\n",
        "shared/d.json": "",
        "shared/unused.json": "",
        "apps/shared/b.json": "",
        "apps/shared/unused.json": "",
        "data/a.json": "",
        "data/unused.json": "",
      },
      expected: ["apps/shared/b.json", "bin/mytool", "data/a.json", "data/tool.json", "js/gen.js", "js/seed.json", "py/gen.py", "shared/d.json", "steps/a.sh", "steps/b.txt"],
    },
    {
      name: "a podspec's word list, and a scheme script's own project",
      files: {
        [PROJECT]: pbxproj({}),
        "apps/ios/Podfile": "pod 'Kit', :path => '../../pods/Kit'\n",
        "pods/Kit/Kit.podspec": "s.source_files = %w[Sources/*.m ../Common/*.h]\n",
        "pods/Common/c.h": "",
        "apps/ios/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme": '<Scheme><ActionContent scriptText = "cat $PROJECT_FILE_PATH/../../../data/a.json"></ActionContent></Scheme>',
        "apps/ios/All.xcworkspace/xcshareddata/xcschemes/All.xcscheme": '<Scheme><ActionContent scriptText = "cat $SRCROOT/../../../data/b.json"></ActionContent><BuildableReference ReferencedContainer = "container:Inner/Inner.xcodeproj"/></Scheme>',
        "apps/ios/Inner/Inner.xcodeproj/project.pbxproj": pbxproj({}),
        "data/a.json": "",
        "data/b.json": "",
        "data/unused.json": "",
      },
      expected: ["data/a.json", "data/b.json", "pods/Common/c.h", "pods/Kit/Kit.podspec"],
    },
    {
      name: "symlinks to a file and a folder, one through another",
      files: { [PROJECT]: pbxproj({ files: ["Shared/a.swift"] }), "libs/real/a.swift": "", "libs/real/b.swift": "", "libs/unused.swift": "", "config/one.json": "" },
      links: { "apps/ios/Shared": "../../libs/current", "libs/current": "real", "apps/ios/one.json": "../../config/one.json" },
      expected: ["config/one.json", "libs/current", "libs/real/a.swift", "libs/real/b.swift"],
    },
  ])("$name", async ({ files, links, expected }) => {
    expect(await outside(files, links ? { links } : {})).toEqual(expected);
  });

  it("follows an Expo app's workspace: its packages, their manifests, config and imports outside it", async () => {
    const files = {
      "package.json": '{"private":true,"workspaces":["apps/*","packages/*"],"scripts":{"postinstall":"patch-package","build":"turbo build"}}',
      "yarn.lock": "",
      "patches/x.patch": "",
      "apps/mobile/package.json": '{"name":"mobile","dependencies":{"expo":"1","@acme/ui":"workspace:*","local":"file:../../vendor/local","react":"19.0.0"}}',
      "apps/mobile/App.tsx": 'import { theme } from "../../assets/theme";\nimport "@acme/undeclared/polyfill";\nconst logo = require("../../assets/logo.png");\n',
      "assets/logo.png": "",
      "assets/logo@2x.png": "",
      "assets/logotype.png": "",
      "apps/mobile/tsconfig.json": '{ // the app\n "extends": "../../tsconfig.base.json", "compilerOptions": { "paths": { "@/*": ["./src/*"], }, }, }',
      "apps/mobile/ios/Podfile": "require File.join(File.dirname(`node --print \"require.resolve('expo/package.json')\"`), \"scripts/autolinking\")\nprops = JSON.parse(File.read(File.join(__dir__, 'Podfile.properties.json'))) rescue {}\ntarget 'App' do\n  use_react_native!(:path => config[:reactNativePath], :app_path => \"#{Pod::Config.instance.installation_root}/..\")\nend\n",
      "tsconfig.base.json": '{"compilerOptions":{"strict":true}}',
      "apps/mobile/app.config.js": 'require("../../config/helper.js");\n',
      "config/helper.js": 'const dir = path.dirname(__filename);\nfs.readFileSync(path.join(dir, "tokens.json"));\n',
      "config/tokens.json": "",
      "assets/theme.ios.ts": "",
      "assets/theme.ts": "",
      "assets/unused.ts": "",
      "packages/ui/package.json": '{"name":"@acme/ui","dependencies":{"@acme/tokens":"^1.0.0"}}',
      "packages/ui/index.ts": "",
      "packages/tokens/package.json": '{"name":"@acme/tokens","version":"1.0.0"}',
      "packages/tokens/index.ts": "",
      "packages/undeclared/package.json": '{"name":"@acme/undeclared"}',
      "packages/undeclared/polyfill.ts": "",
      "vendor/local/package.json": '{"name":"local"}',
      "vendor/local/index.js": "",
      "vendor/other/index.js": "",
    };
    expect(await outside(files, { sub: "apps/mobile", expo: true })).toEqual([
      // Its manifest alone: the package manager checks every workspace package against the lockfile.
      "apps/web/package.json",
      "assets/logo.png", "assets/logo@2x.png", "assets/theme.ios.ts", "assets/theme.ts", "config/helper.js", "config/tokens.json", "package.json",
      "packages/tokens/index.ts", "packages/tokens/package.json", "packages/ui/index.ts", "packages/ui/package.json", "packages/undeclared/package.json", "packages/undeclared/polyfill.ts",
      "patches/x.patch", "tsconfig.base.json", "vendor/local/index.js", "vendor/local/package.json", "yarn.lock",
    ]);
  });
});

describe("resolveUploadScope: anything it can't follow sends the whole project", () => {
  const withScript = (script: string, more: Record<string, string> = {}) => ({ [PROJECT]: pbxproj({ script }), ...more });
  it.each<{ name: string; files: Record<string, string>; reason: string; links?: Record<string, string>; expo?: boolean; sub?: string }>([
    { name: "a path from an unknown variable", files: withScript('cp "$SHARED_ROOT/a.json" .'), reason: "unknown_variable" },
    { name: "a setting from an unknown variable", files: { [PROJECT]: pbxproj({ settings: { INFOPLIST_FILE: "$(PLIST_HOME)/Info.plist" } }) }, reason: "unknown_variable" },
    { name: "a path worked out by a command", files: withScript('ROOT=$(git rev-parse --show-toplevel)\ncat "$ROOT/shared/a.json"'), reason: "wide_tool" },
    { name: "a command built from text", files: withScript('CMD="cat ../a"\neval "$CMD"'), reason: "wide_tool" },
    { name: "a build tool that reads its own files", files: withScript('cd "$SRCROOT/../android" && ./gradlew :shared:build', { "apps/android/build.gradle": "" }), reason: "wide_tool" },
    { name: "a script that enters the project's top", files: withScript('cd "$SRCROOT/../.." && cat x'), reason: "whole_project" },
    { name: "a nested script that goes up in code", files: withScript('python3 "$SRCROOT/../../scripts/gen.py"', { "scripts/gen.py": 'import os\nroot = os.path.dirname(os.path.dirname(__file__))\n' }), reason: "unknown_path" },
    { name: "a here-document of code that goes up", files: withScript("python3 - <<'EOF'\nopen('../../shared/a.json')\nEOF\n"), reason: "unknown_path" },
    { name: "files a script reads the names of", files: withScript('while read -r file; do cp "$file" .; done < ../../lists/files.txt', { "lists/files.txt": "../../shared/a.json" }), reason: "unknown_variable" },
    { name: "a file name printed by a command", files: withScript('FILE="$(cat names.txt)"\nswiftgen --config "$FILE"'), reason: "unknown_variable" },
    { name: "a build phase in another language that goes up", files: { [PROJECT]: pbxproj({ script: 'File.read("../../shared/a.json")' }).replace("/bin/sh", "/usr/bin/ruby") }, reason: "unknown_path" },
    { name: "a build script in JavaScript that adds to its folder's name", files: withScript('node "$SRCROOT/gen.js"', { "apps/ios/gen.js": 'const base = where();\nrequire("fs").readFileSync(base + "/../../shared/a.json");\n' }), reason: "dynamic_script" },
    { name: "a script it writes and runs", files: withScript('echo "source \\"$ROOT_OF_IT/lib.sh\\"" > "$DERIVED_FILE_DIR/gen.sh"\nsh "$DERIVED_FILE_DIR/gen.sh"'), reason: "unknown_command" },
    { name: "a script another one copies into place", files: withScript('sh ../../scripts/render.sh\nsh "$SRCROOT/../../scripts/run.sh"', { "scripts/render.sh": 'cp "$(dirname "$0")/run.sh.in" "$(dirname "$0")/run.sh"\n', "scripts/run.sh.in": "cat ../../shared/a.json\n" }), reason: "unknown_command" },
    { name: "a written script that fills in the project's folder itself", files: withScript("echo 'cat \"$SRCROOT/../../shared/a.json\"' > /tmp/gen.sh\nsh /tmp/gen.sh"), reason: "unknown_path" },
    { name: "a module on a path that goes up", files: withScript('export PYTHONPATH="$SRCROOT/../../scripts"\nMODULE=gen\npython3 -m "$MODULE"', { "scripts/gen.py": "ROOT = Path(__file__).parents[1]\n" }), reason: "unknown_path" },
    { name: "a gem from a path worked out when it runs", files: { [PROJECT]: pbxproj({}), "Gemfile": "gem 'tools', path: File.expand_path('gems/tools', __dir__)\n" }, reason: "dynamic_ruby" },
    { name: "a Gemfile's file joined from a variable", files: { [PROJECT]: pbxproj({}), "Gemfile": "p = File.join(__dir__, \"#{ENV['X']}\", 'Pluginfile')\neval_gemfile(p)\n", "gems/a/a.gemspec": "", "gems/helper.rb": "" }, reason: "dynamic_ruby" },
    { name: "a Gemfile's file added to a path", files: { [PROJECT]: pbxproj({}), "Gemfile": "p = File.join(__dir__, 'fastlane')\neval_gemfile p + '/Pluginfile'\n", "gems/a/a.gemspec": "", "gems/helper.rb": "" }, reason: "dynamic_ruby" },
    { name: "a Gemfile that loads a helper", files: { [PROJECT]: pbxproj({}), "Gemfile": "require_relative 'gems/helper'\n", "gems/a/a.gemspec": "", "gems/helper.rb": "" }, reason: "dynamic_ruby" },
    { name: "a gem's glob", files: { [PROJECT]: pbxproj({}), "Gemfile": "gem 'a', path: 'gems/a', glob: '../b/*.gemspec'\n", "gems/a/a.gemspec": "", "gems/helper.rb": "" }, reason: "dynamic_ruby" },
    { name: "a header named by a macro", files: { [PROJECT]: pbxproj({}), "apps/ios/main.m": '#define CONFIG_HEADER "../../shared/config.h"\n#include CONFIG_HEADER\n', "shared/config.h": "" }, reason: "unknown_path" },
    { name: "a script that Python writes", files: withScript('python3 make.py\nsh "$DERIVED_FILE_DIR/run.sh"', { "apps/ios/make.py": "import os\nopen(os.environ['OUT'], 'w').write(TEXT)\n" }), reason: "unknown_command" },
    { name: "a script of the project that Node replaces", files: withScript('node make.js\nsh run.sh', { "apps/ios/make.js": 'fs.writeFileSync("run.sh", text);\n', "apps/ios/run.sh": "true\n" }), reason: "unknown_command" },
    { name: "a script of the project that is copied over", files: withScript('cp templates/run.sh.in run.sh\nsh run.sh', { "apps/ios/run.sh": "true\n", "apps/ios/templates/run.sh.in": "cat ../../shared/a.json\n" }), reason: "unknown_command" },
    { name: "a script that isn't in the project", files: withScript('sh "$SRCROOT/generated/run.sh"'), reason: "unknown_command" },
    { name: "a script whose name other code puts together", files: withScript('python3 make.py\nsh run.sh', { "apps/ios/make.py": "open(NAME + '.sh', 'w').write(TEXT)\n", "apps/ios/run.sh": "true\n" }), reason: "unknown_command" },
    { name: "a script handed to other code to write", files: withScript('python3 make.py run.sh\nsh run.sh', { "apps/ios/make.py": "open(sys.argv[1], 'w').write(TEXT)\n", "apps/ios/run.sh": "true\n" }), reason: "unknown_command" },
    { name: "a JavaScript file whose name other code puts together", files: withScript('python3 make.py\nnode run.js', { "apps/ios/make.py": "open(NAME + '.js', 'w').write(TEXT)\n", "apps/ios/run.js": "" }), reason: "unknown_command" },
    { name: "a JavaScript file handed to other code to write", files: withScript('export OUT=run.mjs\npython3 make.py\nnode run.mjs', { "apps/ios/make.py": "open(os.environ['OUT'], 'w').write(TEXT)\n", "apps/ios/run.mjs": "" }), reason: "unknown_command" },
    { name: "a tool on its PATH that the build replaces", files: withScript('export PATH="$SRCROOT/bin:$PATH"\nsh child.sh', { "apps/ios/bin/gen": "#!/bin/sh\ntrue\n", "apps/ios/child.sh": "cp new-gen bin/gen\ngen\n" }), reason: "unknown_command" },
    { name: "a tool on its PATH that the build makes", files: withScript('export PATH="$SRCROOT/bin:$PATH"\npython3 make.py\nchmod +x bin/gen\ngen', { "apps/ios/make.py": "open('bin/gen', 'w').write(TEXT)\n" }), reason: "unknown_command" },
    { name: "a compiled program of the project", files: withScript('./tools/gen', { "apps/ios/tools/gen": "\0binary" }), reason: "wide_tool" },
    { name: "a gemspec that reaches out of its folder", files: { [PROJECT]: pbxproj({}), "Gemfile": "gem 'a', path: 'gems/a'\n", "gems/a/a.gemspec": "s.files = Dir['../shared/**/*']\n", "gems/shared/x.rb": "" }, reason: "dynamic_ruby" },
    { name: "text piped into a shell", files: withScript("sed 's/x/y/' steps.txt | sh"), reason: "unknown_command" },
    { name: "a here-document whose variable goes up", files: withScript('SHARED=../../shared\npython3 - <<EOF\nopen("$SHARED/a.json")\nEOF\n'), reason: "unknown_path" },
    { name: "inline code that runs another script", files: withScript("python3 -c \"import runpy; runpy.run_path('gen.py')\"", { "apps/ios/gen.py": "" }), reason: "unknown_path" },
    { name: "a module that goes up, imported by a script", files: withScript("python3 gen.py", { "apps/ios/gen.py": "import lib.where\n", "apps/ios/lib/where.py": "ROOT = Path(__file__).parents[3]\n" }), reason: "unknown_path" },
    { name: "an awk program with a path in it", files: withScript(`awk 'BEGIN { while ((getline l < "../../shared/a.txt") > 0) print l }'`), reason: "unknown_path" },
    { name: "a Swift script that keeps its own path", files: withScript('swift "$SRCROOT/../../scripts/gen.swift"', { "scripts/gen.swift": "let here: String = #filePath\n" }), reason: "unknown_path" },
    { name: "a podspec's text block", files: { [PROJECT]: pbxproj({}), "apps/ios/Kit/Kit.podspec": "files = <<'files'\n  ../../Shared/*.h\nfiles\ns.source_files = files\n" }, reason: "dynamic_ruby" },
    { name: "a script that may be in too many folders", files: withScript(`for D in a b; do :; done\n${'cd "$D"\n'.repeat(20)}`), reason: "too_many_values" },
    { name: "a script that can't be read", files: withScript('echo "unclosed'), reason: "unreadable_script" },
    { name: "an unreadable project", files: { [PROJECT]: "{ objects = { " }, reason: "unreadable_project" },
    { name: "a part of a project not known here", files: { [PROJECT]: pbxproj({ extra: "N1 = { isa = PBXSomethingNew; };" }) }, reason: "unreadable_project" },
    { name: "a reference that leaves the project", files: { [PROJECT]: pbxproj({ files: ["../../../elsewhere/a.swift"] }) }, reason: "outside_project" },
    { name: "a link that leaves the project", files: { [PROJECT]: pbxproj({}) }, links: { "apps/ios/out": "../../../elsewhere" }, reason: "outside_project" },
    { name: "a Swift package path worked out when it runs", files: { [PROJECT]: pbxproj({}), "apps/ios/Kit/Package.swift": 'let base = "../../../libs"\nlet package = Package(name: "Kit", dependencies: [.package(path: base + "/Net")])\n' }, reason: "dynamic_package" },
    { name: "a pod path worked out when it runs", files: { [PROJECT]: pbxproj({}), "apps/ios/Podfile": "%w[A B].each { |n| pod n, :path => \"../../pods/#{n}\" }\n" }, reason: "dynamic_ruby" },
    { name: "a Podfile that needs npm packages, in an app whose build installs none", files: { [PROJECT]: pbxproj({}), "apps/ios/Podfile": "require File.join(File.dirname(`node --print \"require.resolve('react-native/package.json')\"`), 'scripts/react_native_pods')\n" }, reason: "node_packages" },
    { name: "Swift that finds files from its own path", files: { [PROJECT]: pbxproj({}), "apps/ios/Tests/T.swift": "let here = URL(fileURLWithPath: #filePath)\n" }, reason: "unknown_path" },
    { name: "an XcodeGen spec with a variable", files: { "apps/ios/project.yml": "targets:\n  App:\n    sources: ${SHARED}/src\n" }, reason: "unknown_variable" },
    { name: "an unreadable package.json", files: { "apps/mobile/package.json": '{"dependencies":{"expo":"1"}', "apps/mobile/App.js": "" }, sub: "apps/mobile", expo: true, reason: "unreadable_manifest" },
    { name: "a dependency of a kind not known here", files: { "apps/mobile/package.json": '{"dependencies":{"expo":"1","x":"exec:./make.js"}}' }, sub: "apps/mobile", expo: true, reason: "unsupported_dependency" },
    { name: "an install script that runs an unknown tool", files: { "apps/mobile/package.json": '{"dependencies":{"expo":"1"},"scripts":{"postinstall":"codegen --all"}}' }, sub: "apps/mobile", expo: true, reason: "unknown_command" },
    { name: "a Metro config that watches the project's top", files: { "apps/mobile/package.json": '{"dependencies":{"expo":"1"}}', "apps/mobile/metro.config.js": 'const path = require("path");\nconst root = path.resolve(__dirname, "../..");\nmodule.exports = { watchFolders: [root] };\n' }, sub: "apps/mobile", expo: true, reason: "whole_project" },
  ])("$name", async ({ files, links, reason, expo, sub }) => {
    const scope = await scopeOf(files, { ...(links ? { links } : {}), ...(expo ? { expo } : {}), ...(sub ? { sub } : {}) });
    expect(scope).toMatchObject({ mode: "full" });
    expect(scope.fallbackReason?.split(":")[0]).toBe(reason);
    expect(scope.files.files).toHaveLength(Object.keys({ ...UNRELATED, ...files, ...links }).length);
  });

  it("sends the whole project, with no reason to give, when the app is at its top", async () => {
    for (const sub of ["", ".", "App.xcodeproj"]) {
      const scope = await scopeOf({ "App.xcodeproj/project.pbxproj": pbxproj({}) }, { sub });
      expect(scope).toMatchObject({ mode: "full" });
      expect(scope.fallbackReason).toBeUndefined();
    }
  });
});

describe("a narrowed upload's workspace and its listing over time", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  function repository(files: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-scope-git-"));
    dirs.push(root);
    git(root, "init", "-q");
    git(root, "config", "core.autocrlf", "false");
    git(root, "remote", "add", "origin", "https://github.com/acme/mono.git");
    write(root, files);
    git(root, "add", "-A");
    return root;
  }
  const mono = {
    ...UNRELATED,
    [PROJECT]: pbxproj({ files: ["App.swift"] }),
    "apps/ios/App.swift": "",
    "apps/watch/Watch.xcodeproj/project.pbxproj": pbxproj({}),
    "shared/later.json": "{}",
    "package.json": "{}",
  };

  it("never shares a NoMac project, an archive folder or a cache between two apps, or with the whole project", async () => {
    const root = repository(mono);
    const [ios, watch] = await Promise.all(["apps/ios", "apps/watch"].map(async (sub) => (await planProject(root, sub)).prepare!()));
    const full = await prepareNomacDeltaSync(root);
    const plans = await Promise.all([ios!, watch!].map((one) => prepareNomacDeltaSync(root, one.projectFiles, undefined, { workspaceKey: one.scope.workspaceKey, relist: one.relistScope })));
    expect([ios!.scope.mode, watch!.scope.mode]).toEqual(["narrow-v1", "narrow-v1"]);
    expect(plans[0]!.entries.map((entry) => entry.path)).not.toContain("apps/web/index.ts");
    expect(new Set([full.projectId, ...plans.map((plan) => plan.projectId)]).size).toBe(3);
    const scopes = [undefined, ios!.scope, watch!.scope];
    expect(new Set(scopes.map((scope) => cloudPhoneProjectName(root, scope))).size).toBe(3);
    expect(new Set(scopes.map((scope) => cloudPhoneCacheKey("mono", "apps/ios", scope))).size).toBe(3);
    // The whole project keeps the identity it had, so its warm workspace is found again.
    const whole = await resolveUploadScope(root, ios!.repositoryFiles, { sub: undefined, expo: false }, "github.com/acme/mono#");
    expect(full.projectId).toBe(`prj_${whole.workspaceKey.slice(0, 32)}`);
    expect(cloudPhoneProjectName(root, { mode: "full", workspaceKey: whole.workspaceKey })).toBe(cloudPhoneProjectName(root));
  });

  it("brings in a file a manifest names only after the project was listed", async () => {
    const root = repository(mono);
    const prepared = await (await planProject(root, "apps/ios")).prepare!();
    const scoped = { workspaceKey: prepared.scope.workspaceKey, relist: prepared.relistScope };
    const plan = await prepareNomacDeltaSync(root, prepared.projectFiles, undefined, scoped);
    expect(await plan.validateFresh!()).toBe(true);
    expect(prepared.projectFiles.files).not.toContain("shared/later.json");
    // Nothing is added to or removed from the repository: only the manifest's own words change.
    write(root, { [PROJECT]: pbxproj({ files: ["App.swift", "../../shared/later.json"] }) });
    expect(await plan.validateFresh!()).toBe(false);
    expect((await prepareNomacDeltaSync(root, undefined, undefined, scoped)).entries.map((entry) => entry.path)).toContain("shared/later.json");
    const packed = await prepared.packTar();
    fs.rmSync(packed.file, { force: true });
    expect(prepared.projectFiles.files).toContain("shared/later.json");
    expect(prepared.scope).toMatchObject({ mode: "narrow-v1", workspaceKey: scoped.workspaceKey });
  });

  it("moves to the whole project's workspace when an edit can't be followed", async () => {
    const root = repository(mono);
    const prepared = await (await planProject(root, "apps/ios")).prepare!();
    const scoped = { workspaceKey: prepared.scope.workspaceKey, relist: prepared.relistScope };
    write(root, { [PROJECT]: pbxproj({ files: ["App.swift"], script: 'cat "$WHO_KNOWS/x"' }) });
    const plan = await prepareNomacDeltaSync(root, undefined, undefined, scoped);
    expect(plan.projectId).toBe((await prepareNomacDeltaSync(root)).projectId);
    fs.rmSync((await prepared.packTar()).file, { force: true });
    expect(prepared.scope.mode).toBe("full");
    expect(prepared.projectFiles.files).toContain("apps/web/index.ts");
  });
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadESLint } from "eslint";
import eslintConfig from "../eslint.config.mjs";
import { toOxlintConfig } from "../eslint-rules/to-oxlint.mjs";
import lintConfig from "../lint.config.mjs";
import {
  compareCounts,
  countRatchetViolations,
  isEntryScript,
  lintDesktop,
  parseArgs,
  parseBaseline,
  resolveCacheConfig,
  serializeBaseline,
} from "./lint-ratchet.mjs";

const root = path.resolve("/repo");
const file = (rel) => path.join(root, ...rel.split("/"));

describe("lint ratchet", () => {
  it("counts only ade-ui rules, per repo-relative file", () => {
    const counts = countRatchetViolations(
      [
        {
          filePath: file("apps/desktop/src/renderer/b.tsx"),
          messages: [
            { ruleId: "ade-ui/no-raw-z-index" },
            { ruleId: "ade-ui/no-raw-z-index" },
            { ruleId: "react-hooks/exhaustive-deps" },
            { ruleId: null },
          ],
        },
        { filePath: file("apps/desktop/src/renderer/a.tsx"), messages: [{ ruleId: "ade-ui/no-fixed-overlay" }] },
        { filePath: file("apps/desktop/src/renderer/clean.tsx"), messages: [] },
      ],
      root,
    );
    assert.deepEqual(counts, {
      "apps/desktop/src/renderer/a.tsx": { "ade-ui/no-fixed-overlay": 1 },
      "apps/desktop/src/renderer/b.tsx": { "ade-ui/no-raw-z-index": 2 },
    });
    assert.deepEqual(Object.keys(counts), ["apps/desktop/src/renderer/a.tsx", "apps/desktop/src/renderer/b.tsx"]);
  });

  it("recognizes itself as the entry script through a symlinked path", (t) => {
    const script = fs.realpathSync.native(new URL("./lint-ratchet.mjs", import.meta.url));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-link-"));
    const link = path.join(dir, "linked.mjs");
    try {
      fs.symlinkSync(script, link);
    } catch (error) {
      // Windows without Developer Mode cannot create symlinks.
      fs.rmSync(dir, { recursive: true, force: true });
      t.skip(`symlinks unavailable: ${error.code}`);
      return;
    }
    try {
      const moduleUrl = pathToFileURL(script).href;
      assert.equal(isEntryScript(link, moduleUrl, "linux"), true);
      assert.equal(isEntryScript(path.join(dir, "missing.mjs"), moduleUrl, "linux"), false);
      assert.equal(isEntryScript(undefined, moduleUrl, "linux"), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serializes stably and round-trips", () => {
    const text = serializeBaseline({ "z.tsx": { "ade-ui/b": 1, "ade-ui/a": 2 }, "a.tsx": { "ade-ui/a": 1 } });
    assert.equal(
      text,
      '{\n  "version": 1,\n  "files": {\n    "a.tsx": {\n      "ade-ui/a": 1\n    },\n    "z.tsx": {\n      "ade-ui/a": 2,\n      "ade-ui/b": 1\n    }\n  }\n}\n',
    );
    assert.deepEqual(parseBaseline(text), { "a.tsx": { "ade-ui/a": 1 }, "z.tsx": { "ade-ui/a": 2, "ade-ui/b": 1 } });
    assert.throws(() => parseBaseline("[]"));
  });

  it("fails on growth and on new files, reports drops without failing", () => {
    const baseline = { "a.tsx": { "ade-ui/x": 2, "ade-ui/y": 1 }, "gone.tsx": { "ade-ui/x": 3 } };
    const current = { "a.tsx": { "ade-ui/x": 3 }, "new.tsx": { "ade-ui/y": 1 } };
    const { grown, dropped } = compareCounts(baseline, current);
    assert.deepEqual(grown, [
      { file: "a.tsx", rule: "ade-ui/x", before: 2, after: 3 },
      { file: "new.tsx", rule: "ade-ui/y", before: 0, after: 1 },
    ]);
    // a.tsx/y 1→0 and gone.tsx/x 3→0.
    assert.equal(dropped, 4);
  });

  it("is clean when counts are equal or lower", () => {
    const { grown, dropped } = compareCounts({ "a.tsx": { "ade-ui/x": 2 } }, { "a.tsx": { "ade-ui/x": 1 } });
    assert.deepEqual(grown, []);
    assert.equal(dropped, 1);
  });

  it("resolves default local cache, --no-cache, --cache-file, and CI env cleanly", () => {
    const localDefault = resolveCacheConfig(parseArgs([]), {}, root);
    assert.deepEqual(localDefault, {
      cacheFile: path.join(root, ".ade", "cache", "desktop-lint-ratchet.json"),
      isDefault: true,
    });

    assert.deepEqual(resolveCacheConfig(parseArgs(["--no-cache"]), {}, root), {
      cacheFile: null,
      isDefault: false,
    });
    assert.deepEqual(
      resolveCacheConfig(parseArgs(["--cache-file", "/tmp/custom.json", "--no-cache"]), {}, root),
      { cacheFile: null, isDefault: false },
    );
    assert.deepEqual(resolveCacheConfig(parseArgs([]), { CI: "true" }, root), {
      cacheFile: null,
      isDefault: false,
    });
    assert.deepEqual(resolveCacheConfig(parseArgs([]), { CI: "false" }, root), localDefault);

    const ciExplicit = resolveCacheConfig(parseArgs(["--cache-file=/tmp/ci-cache.json"]), { CI: "true" }, root);
    assert.deepEqual(ciExplicit, {
      cacheFile: path.resolve("/tmp/ci-cache.json"),
      isDefault: false,
    });
  });
});

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHAT = "src/renderer/components/chat";
const UI = "src/renderer/components/lanes";
const MAIN = "src/main/services";

// Every rule in lint.config.mjs needs a violation here. Each file also shows
// where a rule applies: the exempt files hold the same code and must be clean.
const TAB_READ = "export const useLanes = () => useAppStore((s: any) => s.lanes);";
const TAB_ROOT = 'import { selectActiveProjectRoot } from "../../state/appStore";\nexport const root = selectActiveProjectRoot;';
const CLOUD = 'import { provider } from "./adeCloud/cloudServerProvider";\nexport const p = provider;';
const STALE_DEPS = "export function useThing(id: string) {\n  useEffect(() => { console.log(id); }, []);\n}";
const FIXED = 'export const Box = () => <div className="fixed z-[90]" />;';
const PROBES = {
  [`${UI}/hooks.ts`]: "export function useA(on: boolean) {\n  if (on) {\n    useState(1);\n  }\n}",
  [`${UI}/deps.ts`]: STALE_DEPS,
  [`${CHAT}/AgentChatComposer.tsx`]: STALE_DEPS,
  [`${UI}/unused.ts`]:
    'import { a, _b } from "./x";\nexport function f(first: string, last: string) {\n  const dead = 1;\n  try { return first; } catch (error) { return null; }\n}',
  [`${UI}/typeOnly.ts`]: 'import { Lane } from "./x";\nexport type L = Lane;',
  [`${CHAT}/tabReads.ts`]: `${TAB_READ}\nexport const r = () => useRootAppStore((s: any) => s.project.rootPath);\nexport const b = () => store.getState().projectBinding;`,
  [`${CHAT}/tabRoot.ts`]: TAB_ROOT,
  [`${CHAT}/codex/tabRoot.ts`]: TAB_ROOT.replace("../../", "../../../"),
  [`${CHAT}/AgentChatPane.tsx`]: `${TAB_ROOT}\n${TAB_READ}`,
  [`${CHAT}/tabReads.test.ts`]: `${TAB_ROOT}\n${TAB_READ}`,
  [`${UI}/tabReads.ts`]: TAB_READ,
  [`${MAIN}/cloud.ts`]: CLOUD,
  [`${MAIN}/cloud.test.ts`]: CLOUD,
  [`${MAIN}/adeCloud/cloudAccess.ts`]: CLOUD.replace("adeCloud/", ""),
  [`${UI}/primitives.tsx`]:
    'import { toast } from "sonner";\nexport const go = () => { window.confirm("x"); toast("y"); };\nexport function LaneBanner() { return <div style={{ position: "fixed", zIndex: 99 }} />; }\nfunction confirm(x: string) { return x; }\nexport const ok = confirm("x");',
  [`${UI}/box.tsx`]: FIXED,
  [`${UI}/box.test.tsx`]: FIXED,
  "src/renderer/components/ui/dialog/box.tsx": FIXED,
  [`${UI}/copy.tsx`]:
    'export const C = ({ lane, pin }: any) => {\n  useMemo(() => pin?.key, [pin]);\n  return <p title="Open ADE">Primary lane {lane.name}</p>;\n};',
  [`${MAIN}/windows.ts`]:
    'import { spawn } from "node:child_process";\nimport { x } from "../../../../ade-cli/src/x";\nexport const p = process.env.PATH;\nexport const k = (key: string) => key.toLowerCase() === "path";\nexport const run = () => spawn("git", [x]);',
  "src/shared/sort.ts": 'export const s = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });',
  // Comments: they silence every rule but the ratcheted ones.
  [`${UI}/comments.tsx`]:
    "// eslint-disable-next-line @typescript-eslint/no-unused-vars -- reason\nconst dead = 1;\nexport function useThing(id: string) {\n  // eslint-disable-next-line react-hooks/exhaustive-deps\n  useEffect(() => { console.log(id); }, []);\n  // eslint-disable-next-line ade-ui/no-fixed-overlay, ade-ui/no-raw-z-index\n  return cn(\"fixed z-50\");\n}",
  [`${UI}/blanket.tsx`]: `/* eslint-disable */\nconst dead = 1;\n${FIXED}`,
  [`${CHAT}/comments.ts`]: `// eslint-disable-next-line chat-scope/no-tab-store-read -- reason\n${TAB_READ}\n// eslint-disable-next-line no-restricted-imports\n${TAB_ROOT}`,
  "src/shared/text.ts": 'export const example = "oxlint-disable";',
  "src/renderer/generated/skipped.tsx": FIXED,
};

const finding = (dir, filePath, m) => `${path.relative(dir, filePath).split(path.sep).join("/")}:${m.line} ${m.ruleId} ${m.severity}`;

describe("oxlint on lint.config.mjs", () => {
  let dir;
  const write = (rel, code) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), `${code}\n`);
  };
  before(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lint-parity-")));
    for (const name of ["lint.config.mjs", "oxlint.config.mjs", "oxlint.ratchet.config.mjs", "eslint-rules"]) {
      fs.cpSync(path.join(desktopDir, name), path.join(dir, name), { recursive: true });
    }
    for (const [rel, code] of Object.entries(PROBES)) write(rel, code);
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("reports what ESLint reports, for every configured rule, and counts disabled ade-ui violations", async () => {
    const ESLint = await loadESLint({ useFlatConfig: true });
    const eslint = new ESLint({ cwd: dir, overrideConfigFile: true, overrideConfig: eslintConfig });
    const expected = (await eslint.lintFiles(["src"])).flatMap((r) =>
      [...r.messages, ...r.suppressedMessages.filter((m) => m.ruleId.startsWith("ade-ui/"))].map((m) => finding(dir, r.filePath, m)),
    );
    const { results } = await lintDesktop({ root: dir });
    const actual = results.flatMap((r) => r.messages.map((m) => finding(dir, r.filePath, m)));
    assert.deepEqual(actual.sort(), expected.sort());

    const configured = new Set(lintConfig.flatMap((block) => Object.keys(block.rules ?? {})));
    const hit = new Set(actual.map((line) => line.split(" ")[1]));
    assert.deepEqual([...configured].filter((rule) => !hit.has(rule)), []);
  });

  it("reuses results only for unchanged files under the same rules", async () => {
    const cacheFile = path.join(dir, "cache", "lint.json");
    const run = async () => {
      const { lintedCount, results } = await lintDesktop({ root: dir, cacheFile });
      return { lintedCount, found: results.flatMap((r) => r.messages.map((m) => finding(dir, r.filePath, m))) };
    };
    const first = await run();
    assert.ok(first.lintedCount > 1);
    assert.deepEqual(await run(), { lintedCount: 0, found: first.found });

    const sort = "src/shared/sort.ts";
    write(sort, `${PROBES[sort]}\n${PROBES[sort].replace("const s ", "const t ")}`);
    const edited = await run();
    assert.equal(edited.lintedCount, 1);
    assert.deepEqual(edited.found.filter((line) => !first.found.includes(line)), [
      `${sort}:2 ade-ui/no-locale-compare-with-options 1`,
    ]);
    write(sort, PROBES[sort]);

    // A file that changes during the run is linted again by the next one.
    const during = lintDesktop({ root: dir, cacheFile: path.join(dir, "cache2", "lint.json") });
    write(sort, "export const s = 1;");
    await during;
    const next = await lintDesktop({ root: dir, cacheFile: path.join(dir, "cache2", "lint.json") });
    assert.equal(next.lintedCount, 1);
    assert.deepEqual(next.results.find((r) => r.filePath.endsWith("sort.ts")).messages, []);
    write(sort, PROBES[sort]);

    const cache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    fs.writeFileSync(cacheFile, JSON.stringify({ ...cache, configFingerprint: "other rules" }));
    assert.deepEqual(await run(), first);
    assert.deepEqual(fs.readdirSync(path.dirname(cacheFile)), ["lint.json"]);
  });

  it("fails on a syntax error and on an oxlint-disable comment", async () => {
    write(`${UI}/zz-broken.ts`, "export const = 1;");
    write(`${UI}/zz-dodge.tsx`, `/* oxlint-disable */\n${FIXED}`);
    const { results } = await lintDesktop({ root: dir });
    for (const name of ["zz-broken.ts", "zz-dodge.tsx"]) {
      const result = results.find((r) => path.basename(r.filePath) === name);
      assert.ok(result?.messages.some((m) => m.severity === 2), name);
      fs.rmSync(result.filePath);
    }
  });

  it("refuses a rule it cannot run and a run that skipped a file", async () => {
    assert.throws(
      () => toOxlintConfig([{ files: ["src/**/*.ts"], rules: { "no-var": "error" } }], { ratchet: false }),
      /does not map to oxlint/,
    );
    const config = path.join(dir, "oxlint.ratchet.config.mjs");
    const original = fs.readFileSync(config, "utf8");
    fs.writeFileSync(config, original.replace("export default toOxlintConfig(", "export default ((c) => ({ ...c, ignorePatterns: [...c.ignorePatterns, 'src/shared/**'] }))(toOxlintConfig(").replace(/;\s*$/, ");\n"));
    try {
      await assert.rejects(lintDesktop({ root: dir }), /linted \d+ files, but there are \d+ to lint/);
    } finally {
      fs.writeFileSync(config, original);
    }
  });
});

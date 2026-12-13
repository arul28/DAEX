#!/usr/bin/env node
// The `schemaFingerprint` of a build: a SHA-256 over the schema the real code
// makes, so any database schema change forces a full update and a JS layer
// never runs against a database shape it was not built for.
//
//   node scripts/release-tools/layers/compute-real-schema-hash.mjs [--json]
//
// Two parts, both canonical and sorted:
// 1. booted: schema-probe.ts, bundled with esbuild and run in a child Node,
//    opens a fresh project database with openKvDb (every migration, the
//    lane-share and automation schedule DDL, the cr-sqlite CRR tables) and a
//    fresh search index, and reports sqlite_master plus the CRR table list.
// 2. sourceDdl: every SQL DDL string literal (create/alter/drop of a table,
//    index, view or trigger) in the main, shared and brain source, per file.
//    This covers DDL that only runs later, inside a service (automation run
//    columns, sync watermarks, the CTO memory archive), with no file list to
//    keep up to date.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { isDirectExecution } from "../../beta/beta-lib.mjs";
import { repoRoot } from "./layer-lib.mjs";

export const DDL_SOURCE_ROOTS = ["apps/desktop/src/main", "apps/desktop/src/shared", "apps/ade-cli/src"];
const DDL_PATTERN = /\b(?:create\s+(?:unique\s+|virtual\s+|temp(?:orary)?\s+)?(?:table|index|view|trigger)|alter\s+table|drop\s+(?:table|index|view|trigger))\b/i;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * String and template literal bodies of a JS/TS source, skipping comments. A
 * template keeps its `${...}` expression text, so a renamed table constant
 * still changes the result. Each open template keeps its own text, so a
 * template nested inside `${...}` never splits the outer one.
 */
export function stringLiterals(source) {
  const out = [];
  let index = 0;
  const templateDepths = [];
  let braceDepth = 0;
  const readQuoted = (quote) => {
    let text = "";
    index += 1;
    while (index < source.length && source[index] !== quote && source[index] !== "\n") {
      if (source[index] === "\\") {
        text += source.slice(index, index + 2);
        index += 2;
        continue;
      }
      text += source[index];
      index += 1;
    }
    index += 1;
    return text;
  };
  const readTemplate = () => {
    let text = "";
    while (index < source.length) {
      const char = source[index];
      if (char === "\\") {
        text += source.slice(index, index + 2);
        index += 2;
        continue;
      }
      if (char === "`") {
        index += 1;
        return { text, open: false };
      }
      if (char === "$" && source[index + 1] === "{") {
        text += "${";
        index += 2;
        return { text, open: true };
      }
      text += char;
      index += 1;
    }
    return { text, open: false };
  };
  let pending = null;
  const pushTemplatePart = (part) => {
    pending = pending === null ? part.text : `${pending}${part.text}`;
    if (part.open) {
      templateDepths.push({ depth: braceDepth, start: index, text: pending });
      pending = null;
      braceDepth += 1;
    } else {
      out.push(pending);
      pending = null;
    }
  };
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      index = source.indexOf("\n", index);
      if (index === -1) break;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (char === "'" || char === "\"") {
      out.push(readQuoted(char));
      continue;
    }
    if (char === "`") {
      index += 1;
      pushTemplatePart(readTemplate());
      continue;
    }
    if (char === "{") braceDepth += 1;
    if (char === "}") {
      braceDepth -= 1;
      const open = templateDepths[templateDepths.length - 1];
      if (open && open.depth === braceDepth) {
        templateDepths.pop();
        pending = `${open.text}${source.slice(open.start, index)}}`;
        index += 1;
        pushTemplatePart(readTemplate());
        continue;
      }
    }
    index += 1;
  }
  if (pending !== null) out.push(pending);
  return out;
}

function listSourceFiles(root, relDir, out) {
  const abs = path.join(root, relDir);
  if (!fs.existsSync(abs)) return;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) listSourceFiles(root, rel, out);
    else if (/\.[cm]?tsx?$/.test(entry.name) && !TEST_FILE.test(entry.name)) out.push(rel);
  }
}

/** `[{ file, statements }]` of the DDL string literals as written, sorted. */
export function collectSourceDdl(root = repoRoot, roots = DDL_SOURCE_ROOTS) {
  const files = [];
  for (const relDir of roots) listSourceFiles(root, relDir, files);
  const result = [];
  for (const file of files.sort()) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    if (!DDL_PATTERN.test(source)) continue;
    // The literal text as written: any edit to it, even inside a quoted
    // default value, changes the fingerprint.
    const statements = [...new Set(stringLiterals(source).filter((text) => DDL_PATTERN.test(text)))].sort();
    if (statements.length > 0) result.push({ file, statements });
  }
  return result;
}

/** Runs schema-probe.ts against fresh temp databases and returns its JSON. */
export async function bootSchema(root = repoRoot) {
  const desktopRequire = createRequire(path.join(root, "apps", "desktop", "package.json"));
  const esbuild = desktopRequire("esbuild");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "daex-schema-hash-"));
  try {
    const outfile = path.join(scratch, "schema-probe.cjs");
    await esbuild.build({
      entryPoints: [path.join(root, "scripts", "release-tools", "layers", "schema-probe.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      outfile,
      packages: "external",
      external: ["electron"],
      logLevel: "silent",
      nodePaths: [path.join(root, "apps", "desktop", "node_modules")],
    });
    const resultFile = path.join(scratch, "schema.json");
    const result = spawnSync(process.execPath, [outfile, scratch, resultFile], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ADE_HOME: path.join(scratch, "ade-home"), DO_NOT_TRACK: "1" },
      windowsHide: true,
    });
    if (result.status !== 0) {
      throw new Error(`schema-probe failed (exit ${result.status}): ${String(result.stderr).trim().slice(-2000)}`);
    }
    return JSON.parse(fs.readFileSync(resultFile, "utf8"));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export async function computeSchemaFingerprint(root = repoRoot) {
  const booted = await bootSchema(root);
  const sourceDdl = collectSourceDdl(root);
  const canonical = JSON.stringify({ schema: 1, booted, sourceDdl });
  return {
    schemaFingerprint: crypto.createHash("sha256").update(canonical).digest("hex"),
    counts: {
      kvDbObjects: booted.kvDb.length,
      crrTables: booted.crrTables.length,
      searchIndexObjects: booted.searchIndex.length,
      sourceDdlFiles: sourceDdl.length,
      sourceDdlStatements: sourceDdl.reduce((sum, entry) => sum + entry.statements.length, 0),
    },
    sourceDdlFiles: sourceDdl.map((entry) => entry.file),
  };
}

if (isDirectExecution(import.meta.url)) {
  const result = await computeSchemaFingerprint();
  if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else console.log(result.schemaFingerprint);
}

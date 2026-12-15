import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultOutputDir = path.resolve(scriptDir, "../dist/web-client");
// Written by vite.startupReport.ts during the build.
const startupReportPath = path.resolve(scriptDir, "../dist/web-client-startup.json");
const hardLimitKilobytes = 1000;
// CI sets a lower limit than the deploy's, so pull requests that each pass are
// unlikely to add up to a blocked deploy. It can only lower the limit.
const maxRawKilobytes = readLimitKilobytes(process.env.ADE_WEBCLIENT_STARTUP_LIMIT_KB);
const forbiddenChunkName = /monaco|graph|terminal|markdown|xterm|katex|pdf/i;

function readLimitKilobytes(value) {
  if (!value?.trim()) return hardLimitKilobytes;
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new Error(`ADE_WEBCLIENT_STARTUP_LIMIT_KB must be a number of kilobytes: ${value}`);
  }
  return Math.min(limit, hardLimitKilobytes);
}

/** What to load later: the largest startup modules and the imports that bring each one in. */
function describeLargestModules() {
  if (!fs.existsSync(startupReportPath)) return "";
  const lines = JSON.parse(fs.readFileSync(startupReportPath, "utf8")).map(({ module, bytes, importedBy }) => (
    `  ${(bytes / 1024).toFixed(1).padStart(6)} KB  ${module}`
    + (importedBy.length > 0 ? `\n             imported by ${importedBy.join(" <- ")}` : "")
  ));
  return "\nEverything here downloads before the sign-in page shows. Load what it doesn't need with import(),"
    + ` or move the part it does need to a small module.\nLargest modules at startup:\n${lines.join("\n")}`;
}

function readAttribute(tag, name) {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
}

function localOutputPath(reference, outputDir) {
  const url = new URL(reference, "https://webclient.invalid/");
  if (url.origin !== "https://webclient.invalid") return null;

  const outputPath = path.resolve(outputDir, `.${decodeURIComponent(url.pathname)}`);
  const relativePath = path.relative(outputDir, outputPath);
  if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    throw new Error(`Webclient entry reference escapes the output directory: ${reference}`);
  }
  return outputPath;
}

/**
 * Walks the first-load graph of a built web client: the generated index.html
 * plus every local script, modulepreload, and stylesheet it references.
 * Throws on forbidden heavy chunks, external entry scripts, and any local
 * reference that resolves outside the output directory.
 */
function readWebclientEntryGraph(outputDir = defaultOutputDir) {
  const indexPath = path.join(outputDir, "index.html");
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Webclient entry check could not find ${indexPath}`);
  }

  const html = fs.readFileSync(indexPath, "utf8");
  const checkedReferences = [];
  const javaScriptPaths = new Set();
  const stylesheetPaths = new Set();

  for (const match of html.matchAll(/<(script|link)\b[^>]*>/gi)) {
    const tagName = match[1].toLowerCase();
    const tag = match[0];
    const relation = readAttribute(tag, "rel")?.toLowerCase().split(/\s+/) ?? [];
    const isCheckedLink = tagName === "link"
      && (relation.includes("modulepreload") || relation.includes("stylesheet"));
    if (tagName !== "script" && !isCheckedLink) continue;

    const reference = readAttribute(tag, tagName === "script" ? "src" : "href");
    if (!reference) continue;
    checkedReferences.push(reference);

    const fileName = path.basename(new URL(reference, "https://webclient.invalid/").pathname);
    // Vite emits [name]-[hash:8]. The hash can contain a banned word by chance
    // (e.g. "Pdf" in index-C3NPdf3K.js), so check only the logical chunk name.
    const chunkName = fileName.replace(/-[\w-]{8}(?=\.(?:js|css)$)/, "");
    if (forbiddenChunkName.test(chunkName)) {
      throw new Error(`Webclient entry references forbidden heavy chunk: ${reference}`);
    }

    const isJavaScript = tagName === "script" || relation.includes("modulepreload");
    const outputPath = isJavaScript || relation.includes("stylesheet")
      ? localOutputPath(reference, outputDir)
      : null;
    if (tagName === "script" && !outputPath) {
      throw new Error(`Webclient entry references external JavaScript: ${reference}`);
    }
    if (outputPath) (isJavaScript ? javaScriptPaths : stylesheetPaths).add(outputPath);
  }

  return {
    html,
    checkedReferences,
    javaScriptPaths: [...javaScriptPaths],
    stylesheetPaths: [...stylesheetPaths],
  };
}

function checkWebclientEntry(outputDir = defaultOutputDir) {
  const { html, checkedReferences, javaScriptPaths } = readWebclientEntryGraph(outputDir);

  if (javaScriptPaths.length === 0) {
    throw new Error("Webclient entry check found no local JavaScript references");
  }

  let totalRawBytes = Buffer.byteLength(html);
  for (const javaScriptPath of javaScriptPaths) {
    if (!fs.existsSync(javaScriptPath)) {
      throw new Error(`Webclient entry references missing JavaScript: ${javaScriptPath}`);
    }
    totalRawBytes += fs.statSync(javaScriptPath).size;
  }

  const totalRawKilobytes = totalRawBytes / 1024;
  console.log(
    `Webclient entry graph: ${totalRawKilobytes.toFixed(1)} KB raw `
    + `(index.html + ${javaScriptPaths.length} JS file${javaScriptPaths.length === 1 ? "" : "s"})`,
  );

  if (totalRawKilobytes > maxRawKilobytes) {
    throw new Error(
      `Webclient entry graph exceeds ${maxRawKilobytes} KB raw: ${totalRawKilobytes.toFixed(1)} KB`
      + describeLargestModules(),
    );
  }

  if (checkedReferences.length === 0) {
    throw new Error("Webclient entry check found no script, modulepreload, or stylesheet references");
  }

  checkWebclientChunkExports(outputDir);
}

/**
 * Verifies every emitted JS chunk parses as a valid ES module with no undefined
 * export bindings (catches Rolldown chunk-splitting bugs like missing
 * `posthog_recorder_exports` or `katex_min_exports` before deploy).
 */
function checkWebclientChunkExports(outputDir = defaultOutputDir) {
  const assetsDir = path.join(outputDir, "assets");
  if (!fs.existsSync(assetsDir)) {
    throw new Error(`Webclient chunk export check could not find ${assetsDir}`);
  }
  const validator = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const vm = require('node:vm');",
    "const dir = process.argv[1];",
    "const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));",
    "if (files.length === 0) { console.error('No JS chunks found in assets directory'); process.exit(1); }",
    "const errors = [];",
    "for (const file of files) {",
    "  const code = fs.readFileSync(path.join(dir, file), 'utf8');",
    "  try { new vm.SourceTextModule(code, { identifier: file }); }",
    "  catch (err) { errors.push(`${file}: ${err instanceof Error ? err.message : String(err)}`); }",
    "}",
    "if (errors.length > 0) { console.error(errors.join('\\n')); process.exit(1); }",
    "console.log(`Webclient chunk export check: ${files.length} JS chunks valid`);",
  ].join("\n");
  try {
    const out = execFileSync(process.execPath, ["--no-warnings", "--experimental-vm-modules", "-e", validator, assetsDir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (out.trim()) console.log(out.trim());
  } catch (error) {
    const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr ?? "").trim() : "";
    throw new Error(`Webclient chunk export check failed:\n${stderr || (error instanceof Error ? error.message : String(error))}`);
  }
}

checkWebclientEntry();

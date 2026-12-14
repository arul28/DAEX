import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { Plugin, OutputFile } from "esbuild";
import type { Node } from "typescript";
import { shiftMap } from "./asciiBundleSource";

// esbuild splits ESM graphs. Convert each output to CJS separately so the
// verified layer reader sees only relative require()s for internal imports.
// Workers, boot shims and sandboxed preloads must stay self-contained.
export function lazyCommonJs(entries: string[], boundary: RegExp): Plugin {
  const plugin: Plugin = {
    name: "lazy-commonjs",
    setup(build) {
      const options = build.initialOptions;
      const points = options.entryPoints;
      if (!points || Array.isArray(points) || !options.outdir || options.write !== false) {
        throw new Error("lazy-commonjs needs named tsup entries and in-memory output");
      }
      const selected = Object.fromEntries(entries.map(name => [name, points[name]]));
      options.entryPoints = Object.fromEntries(Object.entries(points).filter(([name]) => !entries.includes(name)));
      const localRequire = createRequire(path.resolve("package.json"));
      const ts: typeof import("typescript") = localRequire("typescript");
      const esbuild: typeof import("esbuild") = localRequire("esbuild");
      // Splitting every dynamic import produces hundreds of tiny files.
      // Keep local TS imports outside the chosen boundaries lazy *within*
      // their chunk, just as in an ordinary CJS bundle. Leave package imports,
      // import types, computed paths and import attributes alone.
      const groupImports: Plugin = {
        name: "group-local-imports",
        setup(graph) {
          graph.onLoad({ filter: /\.ts$/, namespace: "file" }, async ({ path: file }) => {
            if (file.includes("node_modules")) return;
            const source = await readFile(file, "utf8");
            if (!source.includes("import(")) return;
            const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
            let contents = "";
            let last = 0;
            function visit(node: Node) {
              if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length === 1) {
                const specifier = node.arguments[0];
                if (ts.isStringLiteral(specifier) && specifier.text.startsWith(".") && !boundary.test(specifier.text)) {
                  contents += source.slice(last, node.getStart(tree)) + "Promise.resolve().then(() => require(" + specifier.getText(tree) + "))";
                  last = node.end;
                }
              } else {
                ts.forEachChild(node, visit);
              }
            }
            visit(tree);
            if (last) return { contents: contents + source.slice(last), loader: "ts" };
          });
        },
      };
      build.onEnd(async result => {
        if (result.errors.length) return;
        const graph = await esbuild.build({
          ...options,
          entryPoints: selected,
          format: "esm",
          splitting: true,
          chunkNames: path.posix.join(path.posix.dirname(entries[0]), "lazy-[name]-[hash]"),
          write: false,
          metafile: true,
          plugins: [...(options.plugins ?? []).filter(p => p.name !== plugin.name), groupImports],
        });
        const files = new Map(graph.outputFiles.map(file => [file.path, file]));
        const replace = (file: OutputFile, text: string) => {
          file.contents = Buffer.from(text);
        };
        for (const file of files.values()) {
          if (!file.path.endsWith(".cjs")) continue;
          const map = files.get(file.path + ".map");
          // Leave external import() calls native, including ESM-only SDKs.
          let code = file.text;
          if (code.includes("import(")) {
            const tree = ts.createSourceFile(file.path, code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
            // Each local import gets the same wrapper. Shift the intermediate
            // map before esbuild composes it into the final CJS map. Otherwise
            // even one rewrite moves all later frames on a minified line.
            const columns = new Map<number, number[]>();
            const prefix = "Promise.resolve().then(()=>require";
            let rewritten = "";
            let last = 0;
            function visit(node: Node) {
              if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
                && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])
                && node.arguments[0].text.startsWith("./") && node.arguments[0].text.endsWith(".cjs")) {
                const start = node.getStart(tree);
                const { line, character } = tree.getLineAndCharacterOfPosition(start);
                const edits = columns.get(line) ?? [];
                edits.push(character);
                columns.set(line, edits);
                rewritten += code.slice(last, start) + prefix + code.slice(node.expression.end, node.end) + ")";
                last = node.end;
              } else {
                ts.forEachChild(node, visit);
              }
            }
            visit(tree);
            if (last) {
              code = rewritten + code.slice(last);
              if (map) replace(map, JSON.stringify(shiftMap(JSON.parse(map.text), columns, prefix.length + 1 - "import".length)));
            }
          }
          const input = map ? code + "\n//# sourceMappingURL=data:application/json;base64," + Buffer.from(map.contents).toString("base64") : code;
          const output = await esbuild.transform(input, {
            sourcefile: path.basename(file.path), format: "cjs", target: options.target,
            charset: "ascii",
            minify: options.minify, sourcemap: map ? "external" : false,
          });
          replace(file, output.code);
          if (map) replace(map, output.map);
        }
        // Brain freshness compares the entry file hash. Even a change
        // confined to a fixed-name sibling (bootstrap or RPC) must change it.
        if (entries.length > 1) {
          const entry = files.get(path.resolve(options.outdir!, entries[0] + ".cjs"))!;
          const digest = createHash("sha256");
          for (const name of [...files.keys()].sort()) {
            if (name.endsWith(".cjs")) digest.update(files.get(name)!.contents);
          }
          replace(entry, entry.text + "// Graph SHA-256 " + digest.digest("hex") + "\n");
        }
        result.outputFiles!.push(...graph.outputFiles);
        Object.assign(result.metafile!.inputs, graph.metafile.inputs);
        Object.assign(result.metafile!.outputs, graph.metafile.outputs);
      });
    },
  };
  return plugin;
}

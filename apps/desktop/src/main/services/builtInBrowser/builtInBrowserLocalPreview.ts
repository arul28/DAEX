import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { builtInBrowserUploadRoots, resolveBuiltInBrowserUploadPaths } from "./builtInBrowserCapabilities";
import { isPathInside, pathsEqual } from "../shared/pathCompare";

const assetTypes = new Map(Object.entries({
  ".html": "text/html", ".htm": "text/html", ".css": "text/css",
  ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm",
  ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".ico": "image/x-icon", ".avif": "image/avif",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg",
}));

/** One tab, one unguessable URL. Never expose a directory or the upload scratch roots. */
export async function startBrowserLocalPreview(projectRoot: string | null, file: string) {
  if (!projectRoot) throw new Error("Browser --file needs a project worktree.");
  const root = realpathSync.native(path.resolve(projectRoot));
  const roots = builtInBrowserUploadRoots({ projectRoot: root, observationRoot: null, tmpDir: root })
    .filter((candidate) => candidate === root);
  const resolveFile = (candidate: string) => {
    const [resolved] = resolveBuiltInBrowserUploadPaths([candidate], roots);
    const real = realpathSync.native(resolved!);
    if (!isPathInside(real, root) || !statSync(real).isFile()) throw new Error("Expected a worktree file.");
    return real;
  };
  const entry = resolveFile(file);
  if (path.basename(entry).startsWith(".") || !/\.html?$/i.test(entry)) throw new Error("Browser --file requires an HTML file.");
  const base = path.dirname(entry);
  const prefix = "/" + randomUUID() + "/";
  const server = createServer(async (req, res) => {
    try {
      const pathname = req.url?.split("?")[0];
      if (req.headers.host !== host || !pathname?.startsWith(prefix) || !["HEAD", "GET"].includes(req.method ?? "")) {
        throw new Error();
      }
      const relative = decodeURIComponent(pathname.slice(prefix.length));
      if (/[\\:\0]/.test(relative) || relative.split("/").some((part) => !part || part.startsWith("."))) throw new Error();
      const candidate = path.join(base, relative);
      const mime = assetTypes.get(path.extname(candidate).toLowerCase());
      if (!mime || (mime === "text/html" && !pathsEqual(candidate, entry))) throw new Error();
      const real = resolveFile(candidate);
      if (!isPathInside(real, base) || !pathsEqual(real, candidate)) throw new Error();
      const handle = await open(real, "r");
      try {
        // Verify the open file too, in case a path was replaced during open.
        const stat = await handle.stat({ bigint: true });
        if (!pathsEqual(resolveFile(candidate), real)) throw new Error();
        const current = statSync(real, { bigint: true });
        if (!stat.isFile() || stat.dev !== current.dev || stat.ino !== current.ino) throw new Error();
        res.writeHead(200, {
          "Content-Type": mime, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin",
          "Content-Security-Policy": "frame-ancestors 'none'; worker-src 'none'",
        });
        if (req.method === "HEAD") res.end();
        else await pipeline(handle.createReadStream(), res);
      } finally {
        await handle.close();
      }
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not bind the browser preview.");
  }
  const host = "127.0.0.1:" + address.port;
  let closed = false;
  return {
    url: "http://" + host + prefix + encodeURIComponent(path.basename(entry)),
    close() {
      if (closed) return;
      closed = true;
      server.close();
      server.closeAllConnections();
    },
  };
}

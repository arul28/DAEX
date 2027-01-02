import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ATTACHMENT_UPLOAD_PATH,
  createAttachmentUploadRegistry,
  type AttachmentUploadRegistry,
} from "./attachmentUploadService";

const FALLTHROUGH_BODY = "fell-through";

describe("attachmentUploadService", () => {
  let tempRoot: string;
  let server: http.Server;
  let baseUrl: string;
  let registry: AttachmentUploadRegistry;
  let nowMs: number;

  const attachmentsDir = () => path.join(tempRoot, ".daex", "attachments");

  const listedAttachments = (): string[] => {
    try {
      return fs.readdirSync(attachmentsDir()).sort();
    } catch {
      return [];
    }
  };

  const startServer = async (target: AttachmentUploadRegistry): Promise<void> => {
    server = http.createServer((request, response) => {
      if (target.handleRequest(request, response)) return;
      // Stands in for the real 426 loopback-probe fall-through.
      response.writeHead(426, { "content-type": "text/plain" });
      response.end(FALLTHROUGH_BODY);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (typeof address !== "object" || !address) throw new Error("server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
  };

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-upload-"));
    nowMs = 1_700_000_000_000;
    registry = createAttachmentUploadRegistry({ now: () => nowMs, maxBytes: 1024 });
    await startServer(registry);
  });

  afterEach(async () => {
    registry.dispose();
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const upload = async (
    ticket: string | null,
    body: BodyInit,
    init: RequestInit = {},
  ): Promise<Response> =>
    await fetch(`${baseUrl}${ATTACHMENT_UPLOAD_PATH}`, {
      method: "POST",
      ...init,
      headers: {
        ...(ticket ? { authorization: `Bearer ${ticket}` } : {}),
        ...(init.headers ?? {}),
      },
      body,
    });

  it("stores a posted body under the project attachments dir and returns its path", async () => {
    const issued = registry.issue({ projectRoot: tempRoot, filename: "diagram.PNG" });
    expect(issued.path).toBe(ATTACHMENT_UPLOAD_PATH);
    expect(issued.maxBytes).toBe(1024);
    expect(issued.expiresAtMs).toBeGreaterThan(nowMs);

    const content = Buffer.from("attachment-bytes-\u0000\u00ff", "binary");
    const response = await upload(issued.ticket, content);
    expect(response.status).toBe(200);
    const result = (await response.json()) as { path: string };

    expect(path.dirname(result.path)).toBe(path.resolve(attachmentsDir()));
    expect(path.extname(result.path)).toBe(".png");
    expect(fs.readFileSync(result.path)).toEqual(content);
    expect(listedAttachments()).toHaveLength(1);
    expect(registry.pendingCount()).toBe(0);
  });

  it("falls through for any other pathname", async () => {
    const response = await fetch(`${baseUrl}/`, { method: "GET" });
    expect(response.status).toBe(426);
    expect(await response.text()).toBe(FALLTHROUGH_BODY);
  });

  it("handles the upload path even with a query string appended", async () => {
    const response = await fetch(`${baseUrl}${ATTACHMENT_UPLOAD_PATH}?ticket=nope`, { method: "GET" });
    // Handled by the registry (405), not the 426 fall-through.
    expect(response.status).toBe(405);
  });

  it("rejects a request with no Authorization header", async () => {
    registry.issue({ projectRoot: tempRoot, filename: "a.png" });
    const response = await upload(null, "hello");
    expect(response.status).toBe(401);
    expect(listedAttachments()).toEqual([]);
  });

  it("rejects an unknown ticket", async () => {
    registry.issue({ projectRoot: tempRoot, filename: "a.png" });
    const response = await upload("not-a-real-ticket", "hello");
    expect(response.status).toBe(401);
    expect(listedAttachments()).toEqual([]);
  });

  it("rejects an expired ticket", async () => {
    const issued = registry.issue({ projectRoot: tempRoot, filename: "a.png" });
    nowMs = issued.expiresAtMs + 1;
    const response = await upload(issued.ticket, "hello");
    expect(response.status).toBe(401);
    expect(listedAttachments()).toEqual([]);
  });

  it("consumes a ticket on first use so a replay is rejected", async () => {
    const issued = registry.issue({ projectRoot: tempRoot, filename: "a.txt" });
    const first = await upload(issued.ticket, "hello");
    expect(first.status).toBe(200);
    const replay = await upload(issued.ticket, "hello again");
    expect(replay.status).toBe(401);
    expect(listedAttachments()).toHaveLength(1);
  });

  it("rejects a non-POST method", async () => {
    const issued = registry.issue({ projectRoot: tempRoot, filename: "a.png" });
    const response = await fetch(`${baseUrl}${ATTACHMENT_UPLOAD_PATH}`, {
      method: "GET",
      headers: { authorization: `Bearer ${issued.ticket}` },
    });
    expect(response.status).toBe(405);
    expect(listedAttachments()).toEqual([]);
  });

  it("rejects a declared Content-Length over the cap before reading the body", async () => {
    const issued = registry.issue({ projectRoot: tempRoot, filename: "a.bin" });
    const response = await upload(issued.ticket, Buffer.alloc(2048, 7));
    expect(response.status).toBe(413);
    expect(listedAttachments()).toEqual([]);
  });

  it("caps a chunked body that declares no Content-Length and leaves no .part file", async () => {
    const issued = registry.issue({ projectRoot: tempRoot, filename: "a.bin" });
    const status = await new Promise<number | null>((resolve) => {
      let observed: number | null = null;
      const request = http.request(
        `${baseUrl}${ATTACHMENT_UPLOAD_PATH}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${issued.ticket}`,
            "transfer-encoding": "chunked",
          },
        },
        (response) => {
          observed = response.statusCode ?? null;
          response.resume();
          response.on("end", () => resolve(observed));
          response.on("close", () => resolve(observed));
        },
      );
      // The server answers and drops the socket while we are still writing, so
      // a write-side EPIPE/ECONNRESET is expected — it must not mask a missing
      // response, hence `observed` is the only thing we resolve with.
      request.on("error", () => resolve(observed));
      const chunk = Buffer.alloc(512, 3);
      for (let index = 0; index < 8; index += 1) request.write(chunk);
      request.end();
    });
    // Not `.catch(() => 413)`: a transport failure must fail the test, not pass it.
    expect(status).toBe(413);
    // The response is only written after the `.part` cleanup, so by the time
    // the client sees 413 the attachments dir must hold nothing at all — no
    // final file and no leftover partial.
    expect(listedAttachments()).toEqual([]);
  });

  it("never lets a traversal-shaped filename escape the attachments dir", async () => {
    for (const filename of ["../../../../etc/passwd", "x.png/../../evil.sh", "..\\..\\evil.bat"]) {
      const issued = registry.issue({ projectRoot: tempRoot, filename });
      const response = await upload(issued.ticket, "payload");
      expect(response.status).toBe(200);
      const result = (await response.json()) as { path: string };
      expect(path.dirname(result.path)).toBe(path.resolve(attachmentsDir()));
      // Basename is a fresh UUID plus at most a sanitized extension.
      expect(path.basename(result.path, path.extname(result.path))).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
      expect(fs.existsSync(result.path)).toBe(true);
    }
    expect(fs.existsSync(path.join(tempRoot, ".daex", "evil.sh"))).toBe(false);
  });

  it("preserves pasted-<epoch>.<ext> filenames without overwriting an existing file", async () => {
    const pastedName = "pasted-1797702080649.txt";
    const firstTicket = registry.issue({ projectRoot: tempRoot, filename: pastedName });
    const firstResp = await upload(firstTicket.ticket, "first pasted body");
    expect(firstResp.status).toBe(200);
    const first = (await firstResp.json()) as { path: string };
    expect(path.dirname(first.path)).toBe(path.resolve(attachmentsDir()));
    expect(path.basename(first.path)).toBe(pastedName);
    expect(fs.readFileSync(first.path, "utf8")).toBe("first pasted body");

    // A second upload with the exact same pasted filename falls back to a fresh UUID
    // rather than overwriting the first file.
    const secondTicket = registry.issue({ projectRoot: tempRoot, filename: pastedName });
    const secondResp = await upload(secondTicket.ticket, "second pasted body");
    expect(secondResp.status).toBe(200);
    const second = (await secondResp.json()) as { path: string };
    expect(path.dirname(second.path)).toBe(path.resolve(attachmentsDir()));
    expect(path.basename(second.path)).not.toBe(pastedName);
    expect(path.extname(second.path)).toBe(".txt");
    expect(fs.readFileSync(first.path, "utf8")).toBe("first pasted body");
    expect(fs.readFileSync(second.path, "utf8")).toBe("second pasted body");

    // Traversal-shaped pasted names must never bypass the UUID rule.
    const traversalTicket = registry.issue({ projectRoot: tempRoot, filename: `../${pastedName}` });
    const traversalResp = await upload(traversalTicket.ticket, "traversal body");
    expect(traversalResp.status).toBe(200);
    const traversal = (await traversalResp.json()) as { path: string };
    expect(path.dirname(traversal.path)).toBe(path.resolve(attachmentsDir()));
    expect(path.basename(traversal.path)).not.toBe(pastedName);
  });

  it("never overwrites a pasted-<epoch>.<ext> file created concurrently by another process during upload", async () => {
    const pastedName = "pasted-1797702080650.txt";
    const issued = registry.issue({ projectRoot: tempRoot, filename: pastedName });

    // Stream the upload so the server reserves `pastedName` and opens its `.part`
    // file, then simulate another process creating `pastedName` on disk before
    // this upload finishes and commits.
    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        `${baseUrl}${ATTACHMENT_UPLOAD_PATH}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${issued.ticket}`,
            "transfer-encoding": "chunked",
          },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => { body += chunk; });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.write("part-one-");
      // Poll briefly via immediate turns until the server has created the `.part` file.
      const waitForPart = (attempts: number) => {
        const entries = listedAttachments();
        if (entries.some((name) => name.endsWith(".part"))) {
          fs.writeFileSync(path.join(attachmentsDir(), pastedName), "other process body");
          req.end("part-two");
          return;
        }
        if (attempts <= 0) {
          req.destroy(new Error("timed out waiting for .part file"));
          return;
        }
        setImmediate(() => waitForPart(attempts - 1));
      };
      waitForPart(2000);
    });

    expect(result.status).toBe(200);
    const parsed = JSON.parse(result.body) as { path: string };
    expect(path.dirname(parsed.path)).toBe(path.resolve(attachmentsDir()));
    expect(path.basename(parsed.path)).not.toBe(pastedName);
    expect(path.extname(parsed.path)).toBe(".txt");
    expect(fs.readFileSync(path.join(attachmentsDir(), pastedName), "utf8")).toBe("other process body");
    expect(fs.readFileSync(parsed.path, "utf8")).toBe("part-one-part-two");
    expect(listedAttachments().filter((name) => name.endsWith(".part"))).toEqual([]);
  });

  it("refuses to issue a ticket without a project root", () => {
    expect(() => registry.issue({ projectRoot: "   ", filename: "a.png" })).toThrow(
      /project root/i,
    );
  });

  it("prunes expired tickets instead of leaking them", () => {
    const first = registry.issue({ projectRoot: tempRoot, filename: "a.png" });
    expect(registry.pendingCount()).toBe(1);
    nowMs = first.expiresAtMs + 1;
    registry.issue({ projectRoot: tempRoot, filename: "b.png" });
    expect(registry.pendingCount()).toBe(1);
  });

  it("rejects empty image uploads and cleans up truncated mid-stream disconnects without committing", async () => {
    for (const filename of ["empty.png", "clipboard"]) {
      const emptyTicket = registry.issue({ projectRoot: tempRoot, filename });
      const emptyResponse = await upload(emptyTicket.ticket, Buffer.alloc(0));
      expect(emptyResponse.status).toBe(400);
      expect(listedAttachments()).toEqual([]);
    }

    const truncatedTicket = registry.issue({ projectRoot: tempRoot, filename: "shot.png" });
    await new Promise<void>((resolve) => {
      const req = http.request(
        `${baseUrl}${ATTACHMENT_UPLOAD_PATH}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${truncatedTicket.ticket}`,
            "content-length": "512",
          },
        },
        () => resolve(),
      );
      req.on("error", () => resolve());
      req.write(Buffer.alloc(64, 0xaa));
      const waitForPartThenAbort = (attempts: number) => {
        if (listedAttachments().some((name) => name.endsWith(".part")) || attempts <= 0) {
          req.destroy();
          resolve();
          return;
        }
        setImmediate(() => waitForPartThenAbort(attempts - 1));
      };
      waitForPartThenAbort(2000);
    });
    await new Promise<void>((resolve) => {
      const waitForCleanup = (attempts: number) => {
        if (listedAttachments().length === 0 || attempts <= 0) {
          resolve();
          return;
        }
        setImmediate(() => waitForCleanup(attempts - 1));
      };
      waitForCleanup(2000);
    });
    expect(listedAttachments()).toEqual([]);
  });

  it("aligns staged extension to sniffed image bytes for extensionless or converted image uploads", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46]);

    const noExtTicket = registry.issue({ projectRoot: tempRoot, filename: "clipboard" });
    const noExtRes = await upload(noExtTicket.ticket, png);
    expect(noExtRes.status).toBe(200);
    const noExtBody = (await noExtRes.json()) as { path: string };
    expect(path.extname(noExtBody.path)).toBe(".png");

    const convertedTicket = registry.issue({ projectRoot: tempRoot, filename: "converted.tiff" });
    const convertedRes = await upload(convertedTicket.ticket, jpeg);
    expect(convertedRes.status).toBe(200);
    const convertedBody = (await convertedRes.json()) as { path: string };
    expect(path.extname(convertedBody.path)).toBe(".jpg");

    // Ordinary 0-byte non-image files and non-image extensions stay unaffected.
    for (const filename of ["empty.txt", ".gitkeep", "README"]) {
      const ticket = registry.issue({ projectRoot: tempRoot, filename });
      const response = await upload(ticket.ticket, Buffer.alloc(0));
      expect(response.status).toBe(200);
      const body = (await response.json()) as { path: string };
      expect(path.extname(body.path)).toBe(path.extname(filename));
      expect(fs.statSync(body.path).size).toBe(0);
    }

    const svgTxtTicket = registry.issue({ projectRoot: tempRoot, filename: "snippet.txt" });
    const svgTxtRes = await upload(svgTxtTicket.ticket, Buffer.from("<svg></svg>"));
    expect(svgTxtRes.status).toBe(200);
    const svgTxtBody = (await svgTxtRes.json()) as { path: string };
    expect(path.extname(svgTxtBody.path)).toBe(".txt");
  });
});

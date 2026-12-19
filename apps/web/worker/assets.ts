export type Assets = { fetch(request: Request): Promise<Response> };

function parseKnownContentLength(headers: Headers): number | null {
  if (headers.get("Content-Encoding")) return null;
  const raw = headers.get("Content-Length")?.trim() ?? "";
  if (!/^\d+$/.test(raw)) return null;
  const size = Number(raw);
  return Number.isSafeInteger(size) && size >= 0 ? size : null;
}

function resolveByteRange(range: RegExpExecArray, size: number): { start: number; end: number } {
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
  return { start, end };
}

/**
 * Streams `[start, end]` inclusive from an upstream asset body without buffering
 * the whole MP4 in Worker RAM, cancelling the upstream reader immediately once
 * `end + 1` bytes have been emitted (so Safari's `bytes=0-1` probe reads a single
 * chunk instead of buffering 5 MB).
 */
function sliceByteStream(
  body: ReadableStream<Uint8Array>,
  start: number,
  end: number,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const limit = end + 1;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (offset < limit) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          if (!value || value.byteLength === 0) continue;
          const chunkStart = offset;
          const chunkEnd = offset + value.byteLength;
          offset = chunkEnd;
          if (chunkEnd <= start) continue;
          const sliceStart = Math.max(0, start - chunkStart);
          const sliceEnd = Math.min(value.byteLength, limit - chunkStart);
          // Copy only partial head/tail slices so a 2-byte probe does not pin a
          // 64 KB upstream buffer; forward interior full chunks zero-copy.
          const slice = sliceStart === 0 && sliceEnd === value.byteLength
            ? value
            : value.slice(sliceStart, sliceEnd);
          controller.enqueue(slice);
          if (chunkEnd >= limit) {
            await reader.cancel().catch(() => undefined);
            controller.close();
          }
          return;
        }
        await reader.cancel().catch(() => undefined);
        controller.close();
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

// Static Assets currently ignores Range. Safari probes MP4s with bytes=0-1
// and needs a 206 before it will play or seek. These clips are at most 5 MB.
async function video(request: Request, asset: Response): Promise<Response> {
  const headers = new Headers(asset.headers);
  headers.set("Accept-Ranges", "bytes");
  const range = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get("Range") ?? "");
  const validator = request.headers.get("If-Range");
  if (request.method !== "GET" || !range || (!range[1] && !range[2]) || (validator && validator !== headers.get("ETag"))) {
    return new Response(asset.body, { headers });
  }

  const knownSize = parseKnownContentLength(headers);
  if (knownSize !== null && asset.body) {
    const { start, end } = resolveByteRange(range, knownSize);
    if (start > end) {
      await asset.body.cancel().catch(() => undefined);
      headers.delete("Content-Length");
      headers.set("Content-Range", `bytes */${knownSize}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set("Content-Length", String(end - start + 1));
    headers.set("Content-Range", `bytes ${start}-${end}/${knownSize}`);
    return new Response(sliceByteStream(asset.body, start, end), { status: 206, headers });
  }

  // Fallback only when upstream omitted Content-Length (or sent Content-Encoding).
  const bytes = await asset.blob();
  const size = bytes.size;
  const { start, end } = resolveByteRange(range, size);
  headers.delete("Content-Length");
  if (start > end) {
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  return new Response(bytes.slice(start, end + 1), { status: 206, headers });
}

export async function staticFile(request: Request, path: string, assets: Assets): Promise<Response> {
  const asset = await assets.fetch(request);
  if (asset.status !== 200) return asset;
  const response = new Response(asset.body, asset);
  if (/^\/(?:demo\/)?assets\/.+-[\w-]{8}\.[a-z0-9]+$/.test(path)) {
    response.headers.set("Cache-Control", "public, max-age=31536000, immutable");
  } else if (/^\/(?:film|videos)\//.test(path)) {
    response.headers.set("Cache-Control", "public, max-age=86400, s-maxage=31536000");
  }
  return path.endsWith(".mp4") ? video(request, response) : response;
}

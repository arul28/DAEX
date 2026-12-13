export type Assets = { fetch(request: Request): Promise<Response> };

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

  const bytes = await asset.blob();
  const size = bytes.size;
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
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

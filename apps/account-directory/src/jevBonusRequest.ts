import { nonNegativeIntegerVar, readBoundedBytes } from "./sinkUtils";

/**
 * Reads and checks the body of `POST /jev/systemone` (`jevBonus.ts`).
 *
 * A text call is JSON `{ state, questions }`. A call with images is opt-in,
 * with TypeSafe's own header, and adds `assets`: each image as base64 in the
 * JSON, or as a part of a `multipart/form-data` body whose `request` part is
 * the JSON. Either way TypeSafe gets one JSON body built here from the checked
 * fields, so nothing a caller adds reaches it.
 */

export const JEV_IMAGES_HEADER = "TypeSafe-Danger-Zone-Images";

/** Jev's own cap is 64k tokens a request; this is well above any ADE question. */
const MAX_TEXT_BYTES = 128 * 1024;
const DEFAULT_MAX_IMAGE_BODY_BYTES = 512 * 1024;
/** Above this an env var typo would only buy a slower refusal from TypeSafe. */
const MAX_IMAGE_BODY_BYTES = 2 * 1024 * 1024;
const MAX_IMAGES = 4;
/** TypeSafe bills an image again for each place that names it. */
const MAX_IMAGE_REFERENCES = 8;
/** TypeSafe matches a reference anywhere in the text, so a short one could match a word. */
const REFERENCE = /^[A-Za-z0-9_-]{8,128}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const IMAGE_PART_TYPES = new Set(["", "image/png", "image/jpeg", "image/jpg", "application/octet-stream"]);

type ImageFormat = "png" | "jpg";
type JevAsset = { type: "image"; format: ImageFormat; data_base64: string };
export type JevBonusQuestion = {
  state: string | Record<string, unknown>;
  questions: Record<string, unknown>;
  assets?: Record<string, JevAsset>;
};
export type JevBonusRead =
  | { ok: true; mode: "text" | "vision"; question: JevBonusQuestion }
  | { ok: false; mode: "text" | "vision"; reason: "too_large" | "bad_request" };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The format the bytes really are: a declared one proves nothing. */
function imageFormat(head: Uint8Array): ImageFormat | null {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.every((byte, index) => head[index] === byte)) return "png";
  return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff ? "jpg" : null;
}

function base64Asset(data: unknown): JevAsset | null {
  if (typeof data !== "string" || data.length < 16 || data.length % 4 !== 0 || !BASE64.test(data)) return null;
  const format = imageFormat(Uint8Array.from(atob(data.slice(0, 16)), (char) => char.charCodeAt(0)));
  return format ? { type: "image", format, data_base64: data } : null;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** The checked assets, or null when any one is wrong. `parts` holds a multipart body's other parts. */
async function readAssets(raw: unknown, text: string, parts: FormData | null): Promise<Record<string, JevAsset> | null> {
  const entries = Object.entries(record(raw) ?? {});
  if (entries.length === 0 || entries.length > MAX_IMAGES) return null;
  const assets: Array<[string, JevAsset]> = [];
  let references = 0;
  for (const [reference, value] of entries) {
    const asset = record(value);
    if (!asset || !REFERENCE.test(reference) || (asset.type !== undefined && asset.type !== "image")) return null;
    const uses = text.split(reference).length - 1;
    references += uses;
    if (uses === 0 || references > MAX_IMAGE_REFERENCES) return null;
    let data = asset.data_base64;
    if (asset.part !== undefined) {
      const part = typeof asset.part === "string" && asset.part !== "request" ? parts?.get(asset.part) : null;
      if (!part || typeof part === "string" || !IMAGE_PART_TYPES.has(part.type.toLowerCase())) return null;
      data = toBase64(new Uint8Array(await part.arrayBuffer()));
    }
    const checked = base64Asset(data);
    if (!checked) return null;
    assets.push([reference, checked]);
  }
  return Object.fromEntries(assets);
}

export async function readJevBonusRequest(request: Request, maxImageBodyVar: string | undefined): Promise<JevBonusRead> {
  const mode = request.headers.get(JEV_IMAGES_HEADER)?.trim().toLowerCase() === "true" ? "vision" : "text";
  const refuse = (reason: "too_large" | "bad_request"): JevBonusRead => ({ ok: false, mode, reason });
  const maxBytes = mode === "vision"
    ? Math.min(nonNegativeIntegerVar(maxImageBodyVar) ?? DEFAULT_MAX_IMAGE_BODY_BYTES, MAX_IMAGE_BODY_BYTES)
    : MAX_TEXT_BYTES;
  const contentType = request.headers.get("content-type") ?? "";
  const multipart = /^multipart\/form-data\b/i.test(contentType);
  if (multipart && mode === "text") return refuse("bad_request");

  const read = await readBoundedBytes(request, maxBytes);
  if (!read.ok) return refuse("too_large");
  try {
    let parts: FormData | null = null;
    let body: string;
    if (multipart) {
      parts = await new Response(read.bytes as Uint8Array<ArrayBuffer>, { headers: { "content-type": contentType } }).formData();
      const part = parts.get("request");
      if (part === null) return refuse("bad_request");
      body = typeof part === "string" ? part : await part.text();
    } else {
      body = new TextDecoder().decode(read.bytes);
    }
    const parsed = record(JSON.parse(body));
    const questions = record(parsed?.questions);
    const state = parsed?.state;
    if (!questions || Object.keys(questions).length === 0) return refuse("bad_request");
    if (mode === "text") {
      // Images without the opt-in are refused, never dropped: the answer would be about nothing.
      if (typeof state !== "string" || !state.trim() || parsed?.assets !== undefined) return refuse("bad_request");
      return { ok: true, mode, question: { state, questions } };
    }
    const visionState = typeof state === "string" && state.trim() ? state : record(state);
    if (!visionState) return refuse("bad_request");
    const text = JSON.stringify({ state: visionState, questions });
    if (text.length > MAX_TEXT_BYTES) return refuse("too_large");
    const assets = await readAssets(parsed?.assets, text, parts);
    return assets ? { ok: true, mode, question: { state: visionState, questions, assets } } : refuse("bad_request");
  } catch {
    return refuse("bad_request");
  }
}

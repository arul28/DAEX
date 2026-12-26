import type { CloudEnv } from "./store";

/**
 * Photon (api.photon.codes, Beta API `2026-07-01`): the shared iMessage lines
 * people text their scout on (`scoutTexts.ts`). Plain HTTPS with the project's
 * key, which never leaves this Worker. On a shared line:
 *
 * - Each person's phone is assigned one shared number (a seat). It can be
 *   written to only after that phone has texted it.
 * - A poll carries choices and no question, so the question is a text of its own.
 */

const BASE = "https://api.photon.codes/v1/projects/";
export const PHOTON_VERSION = "2026-07-01";
const TIMEOUT_MS = 15_000;
/** Photon allows a project 5 requests a second: a refused one waits, then goes again. */
const RETRY_WAITS_MS = [400, 1_200];
/** The largest file read back from Photon. */
const MAX_FILE_BYTES = 25 * 1024 * 1024;

export type PhotonEnv = Pick<CloudEnv, "PHOTON_API_KEY" | "PHOTON_PROJECT_ID">;

export class PhotonError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`photon ${status} ${code}`);
    this.name = "PhotonError";
  }
}

export type PhotonAssignment = { id: string; handle: string; assignedPhoneNumber: string };
export type PhotonContent =
  | { type: "text"; format: "plain"; text: string }
  | { type: "poll"; options: Array<{ text: string }> }
  | { type: "attachment"; attachmentId: string }
  | { type: "typing"; active: boolean };
export type PhotonLine = { spaceId: string; senderId: string };

export const photonReady = (env: PhotonEnv): boolean => Boolean(env.PHOTON_API_KEY?.trim() && env.PHOTON_PROJECT_ID?.trim());

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function request(env: PhotonEnv, method: string, path: string, init: { body?: BodyInit; headers?: Record<string, string> } = {}): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(`${BASE}${encodeURIComponent(env.PHOTON_PROJECT_ID?.trim() ?? "")}${path}`, {
      method,
      headers: { authorization: `Bearer ${env.PHOTON_API_KEY?.trim() ?? ""}`, "photon-version": PHOTON_VERSION, accept: "application/json", ...init.headers },
      body: init.body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) return response;
    const problem = await response.json().catch(() => null) as { code?: unknown } | null;
    // A write is retried only under its idempotency key, so it can't land twice.
    const retryable = response.status === 429 || (response.status >= 500 && (method === "GET" || Boolean(init.headers?.["idempotency-key"])));
    if (retryable && attempt < RETRY_WAITS_MS.length) {
      await sleep(RETRY_WAITS_MS[attempt]!);
      continue;
    }
    throw new PhotonError(response.status, typeof problem?.code === "string" ? problem.code.slice(0, 80) : "unknown");
  }
}

function assignmentOf(value: unknown): PhotonAssignment | null {
  const row = value as Partial<PhotonAssignment> | null;
  return row && typeof row.id === "string" && typeof row.handle === "string" && typeof row.assignedPhoneNumber === "string"
    ? { id: row.id, handle: row.handle, assignedPhoneNumber: row.assignedPhoneNumber }
    : null;
}

export async function listAssignments(env: PhotonEnv): Promise<PhotonAssignment[]> {
  const body = await (await request(env, "GET", "/platforms/imessage/assignments")).json() as { assignments?: unknown[] };
  return (body.assignments ?? []).flatMap((row) => assignmentOf(row) ?? []);
}

/** Gives `phone` a shared number, or the one it already holds (a try whose answer was lost). */
export async function assignPhone(env: PhotonEnv, phone: string): Promise<PhotonAssignment> {
  try {
    const made = assignmentOf(await (await request(env, "POST", "/platforms/imessage/assignments", {
      body: JSON.stringify({ handle: phone }),
      headers: { "content-type": "application/json" },
    })).json());
    if (made) return made;
    throw new PhotonError(502, "assignment_unreadable");
  } catch (error) {
    if (error instanceof PhotonError && error.status === 409) {
      const held = (await listAssignments(env)).find((row) => row.handle === phone);
      if (held) return held;
    }
    throw error;
  }
}

/** Frees the seat. Gone already counts as freed. */
export async function releaseAssignment(env: PhotonEnv, assignmentId: string): Promise<void> {
  try {
    const response = await request(env, "DELETE", `/platforms/imessage/assignments/${encodeURIComponent(assignmentId)}`);
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    if (!(error instanceof PhotonError) || (error.status !== 404 && error.status !== 410)) throw error;
  }
}

/** Sends one message; `key` makes a retry of it land once (kept a day). Returns its id. */
export async function sendPhoton(env: PhotonEnv, line: PhotonLine, content: PhotonContent, key?: string): Promise<string | null> {
  const body = await (await request(env, "POST", "/messages", {
    body: JSON.stringify({ spaceId: line.spaceId, senderId: line.senderId, content }),
    headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
  })).json().catch(() => null) as { id?: unknown } | null;
  return typeof body?.id === "string" ? body.id : null;
}

/** Uploads a file (`multipart/related`: its facts, then its bytes) and returns the id a message names. */
export async function uploadFile(env: PhotonEnv, file: { bytes: Uint8Array; contentType: string; name: string }, key: string): Promise<string> {
  const boundary = `daex-${crypto.randomUUID()}`;
  const encoder = new TextEncoder();
  const head = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ contentType: file.contentType, sizeBytes: file.bytes.length, filename: file.name })}\r\n`
    + `--${boundary}\r\nContent-Type: ${file.contentType}\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + file.bytes.length + tail.length);
  body.set(head, 0);
  body.set(file.bytes, head.length);
  body.set(tail, head.length + file.bytes.length);
  const answer = await (await request(env, "POST", "/attachments", {
    body,
    headers: { "content-type": `multipart/related; boundary=${boundary}`, "idempotency-key": key },
  })).json() as { id?: unknown };
  if (typeof answer.id !== "string") throw new PhotonError(502, "attachment_unreadable");
  return answer.id;
}

/** A file a person texted, or null when it is too large to pass on. */
export async function downloadFile(env: PhotonEnv, attachmentId: string): Promise<Response | null> {
  const response = await request(env, "GET", `/attachments/${encodeURIComponent(attachmentId)}/content`, { headers: { accept: "*/*" } });
  if (Number(response.headers.get("content-length") ?? 0) > MAX_FILE_BYTES) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  return response;
}

/* ---- Events ---- */

export type PhotonUser = { id: string; handle: string; kind: string };
/** One message as an event or a read shows it. Only what `scoutTexts.ts` uses. */
export type PhotonMessage = {
  id: string;
  transport: string | null;
  spaceId: string;
  /** Not a chat with one person. */
  group: boolean;
  from: PhotonUser;
  /** The project's own line on a received message. */
  lineId: string | null;
  at: string;
  content:
    /** What the person said: words, files, or both in one message. */
    | { type: "said"; text: string; files: string[] }
    | { type: "poll"; votes: Array<{ userId: string; choices: string[] }> }
    | { type: "other"; name: string };
};
/** `at`: when it happened, the same on every try. */
export type PhotonEvent = { type: string; projectId: string; at: string; message: PhotonMessage };

type Json = Record<string, unknown>;
const record = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? value as Json : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** A mention or a text effect arrives as `xml`: its words, without the tags. */
const wordsOf = (part: Json): string =>
  part.format === "xml"
    ? text(part.text).replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&")
    : text(part.text);

function contentOf(raw: Json): PhotonMessage["content"] {
  const type = text(raw.type);
  if (type === "poll") {
    const words = new Map(list(raw.options).map((option) => [text(record(option).id), text(record(option).text)] as const));
    return {
      type: "poll",
      votes: list(raw.votes).map((vote) => ({
        userId: text(record(vote).userId),
        choices: list(record(vote).optionIds).flatMap((id) => words.get(text(id)) || []),
      })),
    };
  }
  // `group` is one message with several parts, such as a photo with a caption.
  const parts = type === "group" ? list(raw.parts).map(record) : [raw];
  const said = parts.map(wordsOf).filter((entry) => entry.trim()).join("\n");
  const files = parts.flatMap((part) => text(part.attachmentId) || []);
  return said || files.length ? { type: "said", text: said, files } : { type: "other", name: type.slice(0, 40) || "unknown" };
}

/** Reads one event, or null for one that carries no iMessage message. */
export function photonEventOf(raw: unknown): PhotonEvent | null {
  const event = record(raw);
  const data = record(event.data);
  const message = record(data.object);
  const from = record(message.sentBy);
  if (text(message.platform) !== "imessage" || !text(message.id) || !text(record(message.space).id) || !text(from.id)) return null;
  return {
    type: text(event.type),
    projectId: text(data.projectId) || text(message.projectId),
    at: text(event.timestamp),
    message: {
      id: text(message.id),
      transport: text(record(message.metadata).transport) || null,
      spaceId: text(record(message.space).id),
      group: (text(record(message.space).kind) || "direct") !== "direct",
      from: { id: text(from.id), handle: text(from.handle), kind: text(from.kind) },
      lineId: text(record(message.receivedBy).id) || null,
      at: text(message.createdAt),
      content: contentOf(record(message.content)),
    },
  };
}

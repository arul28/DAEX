/**
 * Which Google account agy's sign-in is, asked of agy itself:
 * `agy login --status` prints "Signed in as person@gmail.com (Google OAuth)."
 * and exits 0 (verified 1.5.32). agy reads its own login, from the OS keyring
 * or its file, as it does for every chat and `/usage` read, so DAEX learns the
 * address without reading a secret itself and without a macOS prompt.
 *
 * Only DAEX's pinned agy (never a download), one call at a time, about 0.2 s.
 * The answer is kept for the keyring item it describes (macOS: its creation
 * time) and the auth cache's generation (a sign-in or sign-out here), and for
 * ten minutes at most.
 */
import os from "node:os";
import { providerSelfUpdateEnv } from "../../../shared/pinnedToolSpawnEnv";
import { runReapedCommand } from "../shared/runReapedCommand";
import { resolveAcpExecutable } from "./acpExecutables";
import {
  antigravityAuthGeneration,
  antigravityCredentialEnv,
  peekAntigravityKeyringCreatedAtMs,
  readAntigravitySettings,
} from "./antigravityAuth";

const CACHE_MS = 10 * 60_000;
const TIMEOUT_MS = 8_000;
const SIGNED_IN_AS = /^Signed in as (\S+?@\S+?)(?: \(|\.?\s*$)/m;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The address in `agy login --status`'s answer, or null when it names none. */
export function parseAntigravityStatusEmail(stdout: string): string | null {
  const email = SIGNED_IN_AS.exec(stdout)?.[1]?.trim() ?? "";
  return EMAIL.test(email) ? email : null;
}

type Entry = { at: number; generation: number; itemAt: number | null; email: string | null };
let cache: Entry | null = null;
let inFlight: Promise<string | null> | null = null;

function fresh(entry: Entry | null): entry is Entry {
  return entry != null
    && Date.now() - entry.at < CACHE_MS
    && entry.generation === antigravityAuthGeneration()
    && entry.itemAt === peekAntigravityKeyringCreatedAtMs();
}

/** The last answer while it still describes this sign-in, without asking agy. */
export function peekAntigravityStatusEmail(): string | null {
  return fresh(cache) ? cache.email : null;
}

/** agy's answer, from the cache while it still holds. Null: a key method, no pinned agy, or no address. */
export function antigravityStatusEmail(): Promise<string | null> {
  if (fresh(cache)) return Promise.resolve(cache.email);
  if (inFlight) return inFlight;
  const generation = antigravityAuthGeneration();
  const itemAt = peekAntigravityKeyringCreatedAtMs();
  const call = (async (): Promise<string | null> => {
    const method = readAntigravitySettings(process.env).method;
    // A Gemini API key or Agent Platform login has no Google account.
    if (method === "gemini-api-key" || method === "agent-platform") return null;
    const resolved = resolveAcpExecutable("antigravity");
    if (resolved.source === "fallback-command" || !resolved.path) return null;
    const result = await runReapedCommand(resolved.path, [...(resolved.args ?? []), "login", "--status"], {
      cwd: os.tmpdir(),
      env: { ...antigravityCredentialEnv(process.env, method), ...providerSelfUpdateEnv("antigravity") },
      timeoutMs: TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    });
    return result.exitCode === 0 ? parseAntigravityStatusEmail(result.stdout) : null;
  })().catch(() => null);
  inFlight = call;
  void call.then((email) => {
    if (inFlight === call) inFlight = null;
    // A sign-in or sign-out while agy answered: that answer is about the old one.
    if (generation === antigravityAuthGeneration()) cache = { at: Date.now(), generation, itemAt, email };
  });
  return call;
}

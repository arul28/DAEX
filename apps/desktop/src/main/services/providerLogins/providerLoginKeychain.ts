/** Retained for the allowKeychain action until older clients stop calling it. */
export type AntigravityKeychainSlot = "personal" | "business";

/**
 * What the agent stored, as the login file holds it. `-w` prints the secret
 * as text, or as hex when it has bytes that are not printable. A Go keyring
 * writer may also prefix it (`go-keyring-base64:`, `go-keyring-encoded:`).
 * Null when the result is not a JSON object.
 */
export function decodeKeychainSecret(raw: Buffer): Buffer | null {
  const text = raw.toString("utf8").replace(/\r?\n$/, "");
  const candidates: Buffer[] = [Buffer.from(text, "utf8")];
  if (text.startsWith("go-keyring-base64:")) candidates.unshift(Buffer.from(text.slice("go-keyring-base64:".length), "base64"));
  if (text.startsWith("go-keyring-encoded:")) candidates.unshift(Buffer.from(text.slice("go-keyring-encoded:".length), "hex"));
  if (/^(?:[0-9a-fA-F]{2})+$/.test(text)) candidates.push(Buffer.from(text, "hex"));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate.toString("utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return candidate;
    } catch {
      // The next form.
    }
  }
  return null;
}

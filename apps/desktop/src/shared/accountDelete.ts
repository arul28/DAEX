import { BRAND } from "./brand";
import { ACCOUNT_DELETE_CODES, accountDeleteFailureReason, codedError, withRefusalCode } from "./codedError";
import { readRecord } from "./guards";

// Clerk can take 15 seconds on the server. Give the directory time to answer.
export const ACCOUNT_DELETE_TIMEOUT_MS = 30_000;

function deletionError(reason: keyof typeof ACCOUNT_DELETE_CODES, message: string) {
  const code = ACCOUNT_DELETE_CODES[reason];
  return codedError(withRefusalCode(code, message), code);
}

export function accountDeleteTransportError(error: unknown) {
  switch (accountDeleteFailureReason(error)) {
    case "signed_out":
      return deletionError("signed_out", `Sign in to ${BRAND.NAME} to delete your account.`);
    case "timeout":
      return deletionError("timeout", `${BRAND.NAME} timed out waiting for your account server. Try again in a moment.`);
    default:
      return deletionError("network", `${BRAND.NAME} couldn't reach your account. Check your connection and try again.`);
  }
}

/** Both clients keep the session until the directory explicitly confirms deletion. */
export function accountDeleteResponseError({ status, body }: { status: number; body: unknown }) {
  const result = readRecord(body);
  if (status >= 200 && status < 300 && result?.deleted === true) return null;
  const message = readRecord(result?.error)?.message;
  const reason = status === 401 ? "unauthorized" : status >= 500 && status < 600 ? "unavailable" : "refused";
  return deletionError(reason, typeof message === "string" && message.trim() ? message : "Your account was not deleted. Try again.");
}

/** Shared by the connected and pre-connect paths. Never forward the directory's error or the confirmation text. */
export function accountDeleteAnalyticsProperties(properties: Record<string, unknown>): Record<string, string> | null {
  const { feature, action, outcome, reason } = properties;
  if (feature !== "account" || action !== "delete_account") return null;
  if (outcome === "completed") return { feature, action, outcome };
  if (outcome !== "failed") return null;
  const known = typeof reason === "string" && Object.hasOwn(ACCOUNT_DELETE_CODES, reason);
  return { feature, action, outcome, reason: known ? reason : "unknown" };
}

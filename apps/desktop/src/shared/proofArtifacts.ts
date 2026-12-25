export const COMPUTER_USE_ARTIFACT_KINDS = [
  "screenshot",
  "browser_verification",
  "browser_trace",
  "video_recording",
  "console_logs",
] as const;

export type ComputerUseProofArtifactKind = (typeof COMPUTER_USE_ARTIFACT_KINDS)[number];

function normalizeArtifactToken(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function canonicalizeProofArtifactKey(value: string | null | undefined): ComputerUseProofArtifactKind | null {
  const token = normalizeArtifactToken(value);
  if (!token) return null;
  if (token.includes("screenshot") || token.includes("screen_capture") || token === "screen_shot") {
    return "screenshot";
  }
  if (
    token.includes("browser_verification") ||
    token === "browser_check" ||
    token === "browser_verified" ||
    token.includes("playwright_verification") ||
    token === "web_verification"
  ) {
    return "browser_verification";
  }
  if (
    token.includes("browser_trace") ||
    token.includes("playwright_trace")
  ) {
    return "browser_trace";
  }
  if (token.includes("video_record") || token.includes("screen_record") || token === "video" || token.endsWith("_video")) {
    return "video_recording";
  }
  if (token.includes("console_logs") || token === "console_log" || token.includes("browser_console")) {
    return "console_logs";
  }
  return null;
}

export function normalizeComputerUseArtifactKind(
  value: string | null | undefined,
): ComputerUseProofArtifactKind | null {
  return canonicalizeProofArtifactKey(value);
}

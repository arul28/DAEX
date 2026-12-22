/**
 * Shared types, remote-error/state classifiers, byte-bounded truncation, and
 * privacy-safe Markdown formatting for remote/cloud machine diagnostics.
 *
 * Lives under `apps/desktop/src/shared/` (matching `diagnosticsUpload.ts`) so
 * desktop main, `ade-cli`, and future web/mobile surfaces share one contract
 * with zero cross-app relative imports and zero Node-only built-ins.
 */

/** Tighter per-log caps when a remote brain returns a report to embed inside another report. */
export const REMOTE_LOG_TAIL_MAX_LINES = 50;
export const REMOTE_LOG_TAIL_MAX_BYTES = 10 * 1024;
/** Bounds for a remote brain's embedded diagnostic report (`machine.diagnostics`). */
export const REMOTE_REPORT_DEFAULT_MAX_BYTES = 128 * 1024;
export const REMOTE_REPORT_MIN_MAX_BYTES = 16 * 1024;
export const REMOTE_REPORT_HARD_MAX_BYTES = 160 * 1024;

export type DiagnosticRemoteMachineState =
  | "idle"
  | "connecting"
  | "connected"
  | "parked"
  | "error"
  | "unknown";

export type DiagnosticRemoteMachineRoute = "lan" | "tailnet" | "relay" | "ssh" | "unknown";

export type DiagnosticRemoteMachineError =
  | "disk_full"
  | "authentication"
  | "pairing"
  | "timeout"
  | "unreachable"
  | "unsupported"
  | "generic"
  | "unknown";

export type DiagnosticRemoteMachineKind = "cloud_linux" | "cloud_mac" | "paired" | "ssh";

export type DiagnosticRemoteLiveStatus =
  | "collected"
  | "asleep"
  | "not_connected"
  | "unsupported_brain_version"
  | "timed_out"
  | "failed";

/** Target remote/cloud machine hint carried from error screens / windows into main. */
export type DiagnosticRemoteTargetHint = {
  remoteTargetId?: string | null;
  remoteMachineKey?: string | null;
  remoteProjectId?: string | null;
};

/** Privacy-safe detail about a remote/cloud machine (no names, hostnames, IPs, or raw paths). */
export type DiagnosticRemoteMachineDetail = {
  targetHash: string;
  isPrimary?: boolean;
  kind: DiagnosticRemoteMachineKind;
  connectionState: DiagnosticRemoteMachineState | "not_configured";
  route: DiagnosticRemoteMachineRoute | "none";
  runtimeVersion?: string | null;
  arch?: string | null;
  lastConnectedAt?: string | null;
  latencyMs?: number | null;
  projectCount?: number | null;
  error?: DiagnosticRemoteMachineError | null;
  errorCode?: string | null;
  cloud?: {
    status: string;
    type?: string | null;
    region?: string | null;
    cpu?: number | null;
    memoryGb?: number | null;
    diskGb?: number | null;
    autoSleep?: boolean | null;
    idleTimeoutSeconds?: number | null;
    channel?: string | null;
    templateVersion?: string | null;
    targetTemplate?: string | null;
    updateState?: string | null;
    statusReasonCode?: string | null;
    pastDue?: boolean | null;
    createdAt?: string | null;
    updatedAt?: string | null;
  } | null;
};

/** Wire payload returned by `machine.diagnostics` on a remote brain. */
export type DiagnosticRemoteLiveReportPayload = {
  machineId?: string | null;
  appVersion?: string | null;
  platform?: string | null;
  arch?: string | null;
  generatedAt?: string | null;
  truncated?: boolean;
  report: string;
};

export type DiagnosticRemoteLiveReport = DiagnosticRemoteLiveReportPayload & {
  targetHash: string;
};

export type DiagnosticRemoteDiagnostics = {
  primaryTargetHash?: string | null;
  liveStatus?: DiagnosticRemoteLiveStatus | null;
  machines: readonly DiagnosticRemoteMachineDetail[];
  liveReport?: DiagnosticRemoteLiveReport | null;
};

export function normalizeDiagnosticRemoteState(raw: unknown): DiagnosticRemoteMachineState {
  if (raw === "idle" || raw === "connecting" || raw === "connected" || raw === "parked" || raw === "error") {
    return raw;
  }
  return "unknown";
}

export function normalizeDiagnosticRemoteRoute(raw: unknown): Exclude<DiagnosticRemoteMachineRoute, "unknown"> | null {
  if (raw === "lan" || raw === "tailnet" || raw === "relay" || raw === "ssh") return raw;
  return null;
}

/**
 * Maps remote connection error info/text to a closed, privacy-safe enum so raw
 * hostnames, paths, or error strings never leak into diagnostic reports.
 */
export function classifyDiagnosticRemoteError(
  lastErrorInfo: { failure?: unknown; kind?: unknown } | null | undefined,
  lastError?: unknown,
): DiagnosticRemoteMachineError | null {
  const failure = lastErrorInfo?.failure;
  const kind = lastErrorInfo?.kind;
  if (failure === "timeout") return "timeout";
  if (failure === "unreachable" || kind === "unreachable") return "unreachable";
  // A host key that does not match is the host failing to authenticate.
  if (
    failure === "authentication"
    || kind === "auth_required"
    || kind === "ssh_auth"
    || kind === "host_key"
  ) {
    return "authentication";
  }
  if (failure === "pairing") return "pairing";
  if (kind === "disk_full") return "disk_full";
  if (kind === "unsupported_os") return "unsupported";
  if (kind === "generic") return "generic";

  const raw = [kind, lastError]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
  if (!raw.trim()) return null;
  if (/timeout|timed out/.test(raw)) return "timeout";
  if (/unreachable|connection (?:was )?(?:interrupted|closed|lost)|socket closed|econn|epipe|enotconn/.test(raw)) {
    return "unreachable";
  }
  if (/auth|sign in|credential|permission denied/.test(raw)) return "authentication";
  if (/pair/.test(raw)) return "pairing";
  if (/disk|no space|enospc/.test(raw)) return "disk_full";
  if (/unsupported/.test(raw)) return "unsupported";
  return "unknown";
}

/**
 * Wraps `body` in a fence longer than any backtick run inside it, so a log line
 * or nested Markdown report containing ``` cannot break out of the block.
 */
export function fenceMarkdown(body: string, language = ""): string {
  const longestRun = [...body.matchAll(/`+/g)].reduce((max, match) => Math.max(max, match[0].length), 0);
  const marker = "`".repeat(Math.max(3, longestRun + 1));
  return [marker + language, body, marker].join("\n");
}

const REMOTE_TRUNCATED_SUFFIX = "\n… (remote report truncated to fit upload budget)";
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

export function jsonEncodedUtf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(JSON.stringify(value)).byteLength;
}

/** Trims a UTF-8 diagnostic report cleanly at a newline boundary within `maxBytes`. */
export function truncateDiagnosticReportBytes(
  report: string,
  maxBytes: number,
): { report: string; truncated: boolean } {
  const limit = Math.max(256, Math.floor(maxBytes));
  const bytes = UTF8_ENCODER.encode(report);
  if (bytes.byteLength <= limit) return { report, truncated: false };
  const suffixBytes = UTF8_ENCODER.encode(REMOTE_TRUNCATED_SUFFIX).byteLength;
  const keepBytes = Math.max(0, limit - suffixBytes);
  let slice = UTF8_DECODER.decode(bytes.subarray(0, keepBytes)).replace(/\uFFFD+$/, "");
  const lastNewline = slice.lastIndexOf("\n");
  if (lastNewline > Math.floor(slice.length * 0.5)) slice = slice.slice(0, lastNewline);
  return { report: `${slice.trimEnd()}${REMOTE_TRUNCATED_SUFFIX}`, truncated: true };
}

/**
 * Trims `report` so its JSON-serialized UTF-8 size (counting `\"`, `\\`, `\n`,
 * `\u001b`, etc.) is at most `maxJsonBytes`. Prevents JSONL-heavy embedded
 * remote reports from pushing the upload envelope over `MAX_DIAGNOSTIC_UPLOAD_BYTES`.
 */
export function truncateDiagnosticReportJsonBytes(
  report: string,
  maxJsonBytes: number,
): { report: string; truncated: boolean } {
  const limit = Math.max(512, Math.floor(maxJsonBytes));
  if (jsonEncodedUtf8ByteLength(report) <= limit) return { report, truncated: false };

  let low = 0;
  let high = report.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${report.slice(0, mid).trimEnd()}${REMOTE_TRUNCATED_SUFFIX}`;
    if (jsonEncodedUtf8ByteLength(candidate) <= limit) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let slice = report.slice(0, low);
  // Avoid leaving an unmatched UTF-16 high surrogate at the cut boundary.
  if (slice.length > 0) {
    const lastCode = slice.charCodeAt(slice.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) slice = slice.slice(0, -1);
  }
  const lastNewline = slice.lastIndexOf("\n");
  if (lastNewline > Math.floor(slice.length * 0.5)) slice = slice.slice(0, lastNewline);
  return { report: `${slice.trimEnd()}${REMOTE_TRUNCATED_SUFFIX}`, truncated: true };
}

export function remoteDiagnosticsContextBlock(diag: DiagnosticRemoteDiagnostics | null | undefined): string | null {
  if (!diag || (diag.machines.length === 0 && !diag.liveStatus)) return null;
  const rows: string[] = [];
  if (diag.primaryTargetHash) rows.push(`- Primary target: ${diag.primaryTargetHash}`);
  if (diag.liveStatus) rows.push(`- Live remote logs: ${diag.liveStatus}`);
  for (const m of diag.machines) {
    const bits = [
      `${m.targetHash}${m.isPrimary ? " (primary)" : ""}`,
      `kind=${m.kind}`,
      `state=${m.connectionState}`,
      ...(m.route !== "none" ? [`route=${m.route}`] : []),
      ...(m.runtimeVersion ? [`version=${m.runtimeVersion}`] : []),
      ...(m.arch ? [`arch=${m.arch}`] : []),
      ...(m.latencyMs != null ? [`rtt=${Math.round(m.latencyMs)}ms`] : []),
      ...(m.projectCount != null ? [`projects=${m.projectCount}`] : []),
      ...(m.lastConnectedAt ? [`lastConnected=${m.lastConnectedAt}`] : []),
      ...(m.error ? [`error=${m.error}`] : []),
      ...(m.errorCode ? [`errorCode=${m.errorCode}`] : []),
    ];
    if (m.cloud) {
      const c = m.cloud;
      bits.push(`cloudStatus=${c.status}`);
      if (c.type) bits.push(`cloudType=${c.type}`);
      if (c.region) bits.push(`region=${c.region}`);
      if (c.cpu != null || c.memoryGb != null || c.diskGb != null) {
        bits.push(`resources=${c.cpu ?? "?"}cpu/${c.memoryGb ?? "?"}GB/${c.diskGb ?? "?"}GB-disk`);
      }
      if (c.autoSleep != null) {
        bits.push(`autoSleep=${c.autoSleep}${c.idleTimeoutSeconds != null ? `(${c.idleTimeoutSeconds}s)` : ""}`);
      }
      if (c.channel) bits.push(`channel=${c.channel}`);
      if (c.templateVersion) bits.push(`template=${c.templateVersion}`);
      if (c.targetTemplate && c.targetTemplate !== c.templateVersion) bits.push(`targetTemplate=${c.targetTemplate}`);
      if (c.updateState) bits.push(`updateState=${c.updateState}`);
      if (c.statusReasonCode) bits.push(`statusReason=${c.statusReasonCode}`);
      if (c.pastDue) bits.push("pastDue=true");
      if (c.createdAt) bits.push(`created=${c.createdAt}`);
      if (c.updatedAt) bits.push(`updated=${c.updatedAt}`);
    }
    rows.push(`- ${bits.join("; ")}`);
  }
  return rows.join("\n");
}

export function remoteLiveReportSection(
  live: DiagnosticRemoteLiveReport | null | undefined,
  maxJsonBytes?: number,
): string | null {
  if (!live || !live.report.trim()) return null;
  const trimmedBody = live.report.trim();
  const buildSection = (body: string, isTruncated: boolean): string => {
    const meta = [
      live.machineId ? `machineId=${live.machineId}` : null,
      live.appVersion ? `version=${live.appVersion}` : null,
      live.platform ? `platform=${live.platform}${live.arch ? ` ${live.arch}` : ""}` : null,
      live.generatedAt ? `generated=${live.generatedAt}` : null,
      isTruncated || live.truncated ? "truncated=true" : null,
    ].filter(Boolean).join("; ");
    const header = meta ? `- ${meta}\n\n` : "";
    return `## Remote machine report (${live.targetHash})\n\n${header}${fenceMarkdown(body, "markdown")}`;
  };

  if (maxJsonBytes == null) return buildSection(trimmedBody, false);
  const overheadBytes = jsonEncodedUtf8ByteLength(buildSection("", true));
  const bodyBudget = maxJsonBytes - overheadBytes;
  if (bodyBudget < 512) return null;
  const trimmed = truncateDiagnosticReportJsonBytes(trimmedBody, bodyBudget);
  return buildSection(trimmed.report, trimmed.truncated);
}

// Grammar + send-time expansion for composer @-mentions of DAEX Cloud.
//
// New mentions pin a catalog size. For example, `@cloud:linux?size=large`
// targets Full · Large and `@cloud:linux?size=c-4x16` a Standard 4 CPU,
// 16 GB computer. `@cloud:mac` always names the one Mac specification.
// Older drafts may still contain an unqualified `@cloud:linux`.

// Using `@cloud:<os>` (with a colon) matches `@model:`, `@chat:`, `@lane:`,
// `@mac:` so review-quote neutralization (`threadComments.ts`) and boundary
// parsing work uniformly without false-matching plain `@cloud` words in prose.

import { BRAND } from "./brand";
import { canBorrowCloudRunnerOs } from "./cloudMac";
import { CLOUD_KIND_LABELS, CLOUD_TIER_IDS, cloudRunnerSizeId, cloudShapeOfSizeId, cloudSizeIdOf, isCloudTierId, type CloudSizeId, type CloudTierId } from "./cloudTiers";

export const CLOUD_MENTION_OSES = ["linux", "mac"] as const;
export type CloudMentionOs = (typeof CLOUD_MENTION_OSES)[number];

export type CloudMentionSize = CloudSizeId | "auto";

export type CloudMention = {
  os: CloudMentionOs;
  /** Linux tier or shape. "auto" reads old drafts. Always `null` when `os === "mac"`. */
  size: CloudMentionSize | null;
  /** Unrecognized query parameter values (e.g. `?size=huge`) reported in the agent hint rather than silently dropped. */
  ignoredSize?: string | null;
};

export type ParsedCloudMention = CloudMention & {
  /** The matched canonical token text. */
  token: string;
  /** Offset of the `@` within the source text. */
  start: number;
  end: number;
};

const OS_LABELS: Record<CloudMentionOs, string> = {
  linux: "Linux",
  mac: "Mac",
};

const SIZE_LABELS: Record<CloudTierId, string> = {
  small: "Small",
  medium: "Medium",
  large: "Large",
  xlarge: "X-Large",
};

export function isCloudMentionOs(value: unknown): value is CloudMentionOs {
  return value === "linux" || value === "mac";
}

export function isCloudMentionSize(value: unknown): value is CloudMentionSize {
  return value === "auto" || cloudSizeIdOf(value) !== null;
}

export function normalizeCloudMentionSize(value: unknown): CloudMentionSize | null {
  if (typeof value !== "string") return null;
  return value.trim().toLowerCase() === "auto" ? "auto" : cloudRunnerSizeId(value);
}

export function cloudMentionOsLabel(os: CloudMentionOs): string {
  return OS_LABELS[os];
}

export function cloudMentionSizeLabel(size: CloudMentionSize | null | undefined): string {
  if (!size || size === "auto") return "Choose size";
  if (isCloudTierId(size)) return SIZE_LABELS[size];
  const shape = cloudShapeOfSizeId(size);
  return `${shape.cpu} CPU · ${shape.memoryGb} GB`;
}

export function cloudMentionKind(size: CloudMentionSize | null) {
  return size && size !== "auto" ? cloudShapeOfSizeId(size).type : null;
}

/** Normalize a cloud mention so Mac never carries a Linux size segment. */
export function normalizeCloudMention(mention: { os?: unknown; size?: unknown; ignoredSize?: string | null }): CloudMention {
  const os: CloudMentionOs = isCloudMentionOs(mention.os) ? mention.os : "linux";
  if (os === "mac") return { os: "mac", size: null, ...(mention.ignoredSize ? { ignoredSize: mention.ignoredSize } : {}) };
  const size: CloudMentionSize = normalizeCloudMentionSize(mention.size) ?? "auto";
  return { os: "linux", size, ...(mention.ignoredSize ? { ignoredSize: mention.ignoredSize } : {}) };
}

/** Serialize one DAEX Cloud mention into its chip/draft token form. */
export function formatCloudMentionToken(mention: CloudMention): string {
  const normalized = normalizeCloudMention(mention);
  const ignoredSuffix = normalized.ignoredSize ? `?size=${normalized.ignoredSize}` : "";
  if (normalized.os === "mac") return `@cloud:mac${ignoredSuffix}`;
  if (!normalized.size || normalized.size === "auto") return `@cloud:linux${ignoredSuffix}`;
  return `@cloud:linux?size=${normalized.size}`;
}

// Negative lookahead after `(linux|mac)` keeps prose words like `@cloud:macos`
// or `@cloud:linuxes` from matching as a chip plus leftover letters.
const CLOUD_TOKEN_SOURCE = "(?:^|[\\s(\\[{,])@cloud:(linux|mac)(?![A-Za-z0-9_-])(?:\\?([A-Za-z0-9=&._-]+))?";
const TRAILING_PROSE_RE = /[.:-]+$/;

function parseQuerySize(query: string | undefined): { size: CloudMentionSize | null; ignoredSize: string | null } {
  for (const pair of (query ?? "").split("&")) {
    const [key, value] = pair.split("=");
    if (key === "size" && value) {
      const normalized = normalizeCloudMentionSize(value);
      if (normalized) return { size: normalized, ignoredSize: null };
      return { size: null, ignoredSize: value };
    }
  }
  return { size: null, ignoredSize: null };
}

/** Find every `@cloud:` token in `text`, in document order. */
export function parseCloudMentions(text: string): ParsedCloudMention[] {
  if (!text || !text.includes("@cloud:")) return [];
  const re = new RegExp(CLOUD_TOKEN_SOURCE, "g");
  const out: ParsedCloudMention[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const os = match[1] as CloudMentionOs;
    let query = match[2];
    if (query) query = query.replace(TRAILING_PROSE_RE, "");
    const tokenStart = (match.index ?? 0) + match[0]!.indexOf("@cloud:");
    const token = `@cloud:${os}${query ? `?${query}` : ""}`;
    const parsedSize = parseQuerySize(query);
    const size = os === "mac" ? null : (parsedSize.size ?? "auto");
    const ignoredSize = os === "mac"
      ? (parsedSize.size ?? parsedSize.ignoredSize)
      : parsedSize.ignoredSize;
    out.push({
      os,
      size,
      ...(ignoredSize ? { ignoredSize } : {}),
      token,
      start: tokenStart,
      end: tokenStart + token.length,
    });
  }
  return out;
}

/** Parse one token such as `@cloud:linux?size=medium` or `@cloud:mac`. */
export function parseCloudMentionToken(token: string): CloudMention | null {
  const [first] = parseCloudMentions(token.trim());
  if (!first || first.token !== token.trim()) return null;
  return { os: first.os, size: first.size, ...(first.ignoredSize ? { ignoredSize: first.ignoredSize } : {}) };
}

/** Compact label for sent-message chips, transcripts, and hover cards. */
export function cloudMentionChipLabel(mention: CloudMention): string {
  const normalized = normalizeCloudMention(mention);
  if (normalized.os === "mac") return `${BRAND.CLOUD_NAME} · Mac`;
  const sizePart = normalized.size && normalized.size !== "auto"
    ? ` · ${CLOUD_KIND_LABELS[cloudShapeOfSizeId(normalized.size).type]} · ${cloudMentionSizeLabel(normalized.size)}`
    : "";
  return `${BRAND.CLOUD_NAME} · Linux${sizePart}`;
}

export const CLOUD_MENTION_MAX_PER_MESSAGE = 4;

/** A computer a tag asks for. `size: null` on Linux: no size named, so the account's default one. */
export type CloudTagAsk = { os: CloudMentionOs; size: CloudSizeId | null; token: string };

/** The first line of picked page, app or simulator content, on every client. Nothing marks where it ends. */
const PICKED_CONTEXT = / context attached by the user\./;

/**
 * Inline code out of one paragraph. A backtick with no partner can't be told
 * apart from a real one: then everything from the paragraph's first backtick goes.
 */
function withoutInlineCode(paragraph: string): { text: string; unpaired: boolean } {
  const runs = [...paragraph.matchAll(/`+/g)];
  let text = "";
  let at = 0;
  for (let open = 0; open < runs.length; open++) {
    let close = open + 1;
    while (close < runs.length && runs[close]![0].length !== runs[open]![0].length) close++;
    if (close >= runs.length) return { text: paragraph.slice(0, runs[0]!.index), unpaired: true };
    text += `${paragraph.slice(at, runs[open]!.index)} `;
    at = runs[close]!.index! + runs[close]![0].length;
    open = close;
  }
  return { text: text + paragraph.slice(at), unpaired: false };
}

/**
 * The person's own words in a message: without what they quoted (an earlier
 * answer, a review comment's quote, `>` lines), what an `@` mention or an
 * attached issue brought in, attached file names, and code. In doubt it is a
 * quote: then DAEX asks.
 */
function withoutQuotes(text: string): string {
  if (PICKED_CONTEXT.test(text)) return "";
  const lines: string[] = [];
  let fence = "";
  for (const line of text.replace(/<(ade-chat-context|ade-mention|quote|untrusted-data)\b[^>]{0,2000}>[\s\S]*?(?:<\/\1>|$)/gi, "\n\n").split(/\r?\n/)) {
    const lead = /^(?:\s|>|[-*+]\s|\d{1,9}[.)]\s)*/.exec(line)![0];
    const rest = line.slice(lead.length);
    const mark = /^(?:`{3,}|~{3,})/.exec(rest)?.[0] ?? "";
    if (fence) {
      if (mark[0] === fence[0] && mark.length >= fence.length && !rest.slice(mark.length).trim()) fence = "";
    } else if (mark) fence = mark;
    else if (!lead.includes(">") && (lead.trim() || !/^(?: {4}|\t)/.test(line)) && !/^\d+\. (?:Image file|Image URL|File): /.test(line)) {
      lines.push(line);
      continue;
    }
    // What was left out ends the paragraph, so a backtick can't pair across it.
    lines.push("");
  }
  const own: string[] = [];
  for (const paragraph of lines.join("\n").split(/\n\s*\n/)) {
    const { text: words, unpaired } = withoutInlineCode(paragraph);
    own.push(words);
    if (unpaired) break;
  }
  return own.join("\n\n");
}

/** The cloud computers the person tagged in their own words. A tag with a size DAEX doesn't know asks for nothing. */
export function cloudTagsOf(text: string): CloudTagAsk[] {
  if (!text || !text.includes("@cloud:")) return [];
  const out = new Map<string, CloudTagAsk>();
  for (const mention of parseCloudMentions(withoutQuotes(text))) {
    if (mention.ignoredSize || out.has(mention.token)) continue;
    out.set(mention.token, { os: mention.os, size: mention.size === "auto" ? null : mention.size, token: mention.token });
    if (out.size >= CLOUD_MENTION_MAX_PER_MESSAGE) break;
  }
  return [...out.values()];
}

/**
 * Detail for one `<ade-mention kind="cloud">` block expanded at send time.
 * Gives the agent the exact flags for borrowing a DAEX Cloud runner from this
 * chat (or running directly here when this chat already runs on a DAEX Cloud
 * computer of the same OS) and for starting a separate cloud lane if asked.
 */
export function buildCloudMentionDetail(
  mention: CloudMention,
  options?: { hostCloudOs?: CloudMentionOs | null },
): {
  kind: "cloud";
  id: string;
  title: string;
  attributes: Array<[string, string]>;
  hint: string;
} {
  const normalized = normalizeCloudMention(mention);
  const hostCloudOs = options?.hostCloudOs ?? null;
  const osFlag = `--os ${normalized.os}`;
  const explicitSize: CloudSizeId | null = normalized.os === "linux" && normalized.size && normalized.size !== "auto"
    ? normalized.size
    : null;
  const sizeFlag = explicitSize ? ` --size ${explicitSize}` : "";
  const runnerFlags = `${osFlag}${sizeFlag}`;
  const laneSizeFlag = explicitSize && !isCloudTierId(explicitSize) ? ` --shape ${explicitSize}` : sizeFlag;
  const sizeGuidance = normalized.os === "mac"
    ? `Mac uses ${BRAND.CLOUD_NAME} Mac's fixed spec.`
    : explicitSize
      ? `Use exact size \`${explicitSize}\`.`
      : `No size selected. Pick the smallest size that fits the job (\`small\` for light scripts, \`medium\` for Electron/dev servers, \`large\` or \`xlarge\` for Docker, Android, or heavy monorepo builds). The tag covers the person's default size; ${BRAND.NAME} may ask them about a bigger one.`;
  const androidRunsHere = normalized.os === "linux" && (!explicitSize || cloudShapeOfSizeId(explicitSize).type === "vm");
  const pinExamples = normalized.os === "mac"
    ? `\`${BRAND.CLI} devices use app@cloud --os mac\` (or \`screen@cloud --os mac\`, \`ios@cloud --os mac\`)`
    : androidRunsHere
      ? `\`${BRAND.CLI} devices use app@cloud ${runnerFlags}\` (or \`screen@cloud\`, \`android@cloud\`)`
      : `\`${BRAND.CLI} devices use app@cloud ${runnerFlags}\` (or \`screen@cloud\`; Android requires Full Linux)`;
  const toolVerbs = normalized.os === "mac"
    ? `\`${BRAND.CLI} app-control\`, \`${BRAND.CLI} screen\`, or \`${BRAND.CLI} apple\``
    : androidRunsHere
      ? `\`${BRAND.CLI} app-control\`, \`${BRAND.CLI} screen\`, or \`${BRAND.CLI} android\``
      : `\`${BRAND.CLI} app-control\` or \`${BRAND.CLI} screen\``;
  const ignoredNote = normalized.ignoredSize
    ? normalized.os === "mac"
      ? `Ignored from the chip: size "${normalized.ignoredSize}" (${BRAND.CLOUD_NAME} Mac has one fixed spec).`
      : `Ignored from the chip: size "${normalized.ignoredSize}" (use a catalog shape or ${CLOUD_TIER_IDS.join(", ")}).`
    : null;
  const sameCloudOs = hostCloudOs !== null && !canBorrowCloudRunnerOs(normalized.os, hostCloudOs);
  const headerLine = `The user explicitly tagged ${BRAND.CLOUD_NAME} (${cloudMentionOsLabel(normalized.os)}${explicitSize ? `, ${CLOUD_KIND_LABELS[cloudShapeOfSizeId(explicitSize).type]} · ${cloudMentionSizeLabel(explicitSize)}` : ""}).`;
  const separateLaneLine = `- Only if the user explicitly asks to start a whole separate lane/agent on ${BRAND.CLOUD_NAME}: \`${BRAND.CLI} chat create --machine cloud ${osFlag}${laneSizeFlag} --provider <p> --model <id> --prompt "<task>"\`.`;

  const hintLines = sameCloudOs
    ? [
        headerLine,
        `This chat already runs on a ${BRAND.CLOUD_NAME} ${cloudMentionOsLabel(hostCloudOs)} computer, so do not borrow a second ${cloudMentionOsLabel(hostCloudOs)} runner or pass \`--machine cloud ${osFlag}\`.`,
        `- Run tools, apps, screens, or builds directly here without \`--machine cloud\` (use normal ${toolVerbs} or shell commands on this computer).`,
        explicitSize
          ? `- If this task needs size \`${explicitSize}\`, ask the person to resize this computer: \`${BRAND.CLI} cloud resize --request${laneSizeFlag} --reason "<why>"\`.`
          : null,
        separateLaneLine,
        ignoredNote,
      ]
    : [
        headerLine,
        sizeGuidance,
        hostCloudOs !== null
          ? `- This chat runs on a ${BRAND.CLOUD_NAME} ${cloudMentionOsLabel(hostCloudOs)} computer and can borrow a ${BRAND.CLOUD_NAME} ${cloudMentionOsLabel(normalized.os)} runner as a second computer, at full price:`
          : `- To run tools, apps, screens, or builds on ${BRAND.CLOUD_NAME} while keeping this chat local (the default when the user asks you to run/test something on ${BRAND.CLOUD_NAME}):`,
        `  • Pin a device for this chat: ${pinExamples}, then run normal ${toolVerbs} commands.`,
        `  • Or target one command directly: \`${BRAND.CLI} app-control launch --machine cloud ${runnerFlags} -- <command>\` or \`${BRAND.CLI} shell start --machine cloud ${runnerFlags} --wait -- <command>\`.`,
        hostCloudOs !== null
          ? `  • ${BRAND.CLOUD_NAME} boots a private ${cloudMentionOsLabel(normalized.os)} runner for this chat, streams its screen/app into your Work tools pane, and shows both computers in the chat header.`
          : `  • Your chat stays local; ${BRAND.CLOUD_NAME} boots a private runner for this chat, streams its screen/app into your Work tools pane, and shows its status card in the chat header.`,
        separateLaneLine,
        `- When finished with a borrowed runner (or if the user asks to stop it): \`${BRAND.CLI} cloud runner stop\` (sleeps it) or \`${BRAND.CLI} cloud runner delete\`.`,
        ignoredNote,
      ];

  return {
    kind: "cloud",
    id: normalized.os === "mac" ? "mac" : (explicitSize ? `linux-${explicitSize}` : "linux"),
    title: cloudMentionChipLabel(normalized),
    attributes: [
      ["os", normalized.os],
      ["size", normalized.os === "mac" ? "" : (normalized.size ?? "auto")],
    ].filter((pair): pair is [string, string] => pair[1].length > 0),
    hint: hintLines.filter(Boolean).join("\n"),
  };
}

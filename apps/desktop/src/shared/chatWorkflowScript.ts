/**
 * The plan a Claude dynamic workflow's script declares: `export const meta =
 * { name, description, phases: [{ title, detail }] }`.
 *
 * One parser, shared by the transcript's script row and the chat-actions pane's
 * workflow section, so the two surfaces can never disagree about the run's name
 * or its phases. Pure string work: the script is provider-authored text and
 * every field is best-effort — an unparseable script yields nulls, never throws.
 */
export type ChatWorkflowScriptPlan = {
  /** `meta.name`, when the script declares one. */
  name: string | null;
  /** `meta.phases` titles, in plan order. Declared, not live. */
  phases: string[];
  /** Total line count, for the `N lines` label. */
  lines: number;
};

/**
 * The `meta` object literal a workflow script declares, when it parses.
 *
 * Everything below reads *inside* this block: a script's own helpers and agents
 * can carry a `name:` too, and matching anywhere in the file would report an
 * unrelated helper as the run's name (or a nested object's `phases` as its plan).
 */
function readWorkflowMetaBlock(script: string): string | null {
  const start = /(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+meta\s*=\s*\{/.exec(script);
  if (!start) return null;
  const open = script.indexOf("{", start.index);
  if (open === -1) return null;
  let depth = 0;
  for (let index = open; index < script.length; index += 1) {
    const char = script[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return script.slice(open + 1, index);
    }
  }
  return null;
}

/** `meta.name` from a workflow script, e.g. `name: 'skate-build'`. */
export function readWorkflowMetaName(script: string): string | null {
  const meta = readWorkflowMetaBlock(script);
  if (!meta) return null;
  const match = /(?:^|,|\n)\s*name\s*:\s*(['"`])([^'"`\n]+)\1/.exec(meta);
  return match?.[2]?.trim() || null;
}

/** The `meta.phases` titles a workflow script declares, in order. */
export function readWorkflowMetaPhases(script: string): string[] {
  const meta = readWorkflowMetaBlock(script);
  if (!meta) return [];
  const block = /(?:^|,|\n)\s*phases\s*:\s*\[([\s\S]*?)\]/.exec(meta)?.[1];
  if (!block) return [];
  const titles: string[] = [];
  const pattern = /title\s*:\s*(['"`])([^'"`\n]+)\1/g;
  let match: RegExpExecArray | null = pattern.exec(block);
  while (match) {
    const title = match[2]!.trim();
    if (title) titles.push(title);
    match = pattern.exec(block);
  }
  return titles;
}

/** The plan of one script. Null when the string is empty. */
export function readWorkflowScriptPlan(script: string | null | undefined): ChatWorkflowScriptPlan | null {
  if (typeof script !== "string" || !script.trim().length) return null;
  return {
    name: readWorkflowMetaName(script),
    phases: readWorkflowMetaPhases(script),
    lines: script.split(/\r?\n/).length,
  };
}

function skipPythonQuotedString(script: string, start: number): { end: number; value: string } | null {
  const quote = script[start];
  if (quote !== "'" && quote !== "\"") return null;
  const triple = script[start + 1] === quote && script[start + 2] === quote;
  const delimLen = triple ? 3 : 1;
  let i = start + delimLen;
  let value = "";
  while (i < script.length) {
    const ch = script[i]!;
    if (ch === "\\" && i + 1 < script.length) {
      const next = script[i + 1]!;
      value += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next;
      i += 2;
      continue;
    }
    if (triple) {
      if (ch === quote && script[i + 1] === quote && script[i + 2] === quote) {
        return { end: i + 3, value };
      }
      value += ch;
      i += 1;
      continue;
    }
    if (ch === quote) return { end: i + 1, value };
    if (ch === "\n" || ch === "\r") return { end: i, value };
    value += ch;
    i += 1;
  }
  return { end: script.length, value };
}

function isIdentChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

function skipWsAndComments(script: string, start: number): number {
  let i = start;
  while (i < script.length) {
    const ch = script[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
    } else if (ch === "#") {
      while (i < script.length && script[i] !== "\n") i += 1;
    } else {
      break;
    }
  }
  return i;
}

/**
 * Static `phase("…")` / `phase('…')` titles declared in an Antigravity Python
 * `run_workflow` script, in source order (deduplicated, skipping comments and
 * string literals, supporting apostrophes inside double quotes and multiline
 * calls).
 */
export function readPythonWorkflowPhases(script: string): string[] {
  const titles: string[] = [];
  const seen = new Set<string>();
  let i = 0;

  while (i < script.length && titles.length < 50) {
    const ch = script[i]!;
    if (ch === "#") {
      while (i < script.length && script[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      const str = skipPythonQuotedString(script, i);
      i = str ? str.end : i + 1;
      continue;
    }
    if (
      script.startsWith("phase", i)
      && !isIdentChar(script[i - 1])
      && script[i - 1] !== "."
      && !isIdentChar(script[i + 5])
    ) {
      const openParen = skipWsAndComments(script, i + 5);
      if (script[openParen] === "(") {
        const argStart = skipWsAndComments(script, openParen + 1);
        const quote = script[argStart];
        if (quote === "'" || quote === "\"") {
          const parsed = skipPythonQuotedString(script, argStart);
          if (parsed) {
            let closeParen = skipWsAndComments(script, parsed.end);
            if (script[closeParen] === ",") closeParen = skipWsAndComments(script, closeParen + 1);
            if (script[closeParen] === ")") {
              const title = parsed.value.trim();
              if (title && !title.includes("\n") && !seen.has(title)) {
                seen.add(title);
                titles.push(title);
              }
              i = closeParen + 1;
              continue;
            }
          }
        }
      }
      i += 5;
      continue;
    }
    i += 1;
  }

  return titles;
}

/**
 * Plan + script text extracted from a dynamic workflow tool call — Claude's
 * `Workflow` (`args.script`) or Antigravity's `run_workflow` (`args.Script`,
 * `args.Description`). Null for other tools or a `ScriptPath`-only call with
 * no inline script text.
 */
export function readWorkflowToolCallPlan(
  toolName: string,
  rawArgs: unknown,
): (ChatWorkflowScriptPlan & { script: string }) | null {
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
    ? (rawArgs as Record<string, unknown>)
    : null;
  if (!args) return null;
  if (toolName === "Workflow") {
    const script = typeof args.script === "string" ? args.script : null;
    const plan = readWorkflowScriptPlan(script);
    return plan && script ? { ...plan, script } : null;
  }
  if (toolName === "run_workflow") {
    const script = typeof args.Script === "string" ? args.Script : null;
    if (!script || !script.trim().length) return null;
    const description = typeof args.Description === "string" && args.Description.trim().length > 0
      ? args.Description.trim()
      : null;
    return {
      name: description,
      phases: readPythonWorkflowPhases(script),
      lines: script.split(/\r?\n/).length,
      script,
    };
  }
  return null;
}

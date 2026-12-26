/**
 * What a provider's approval is about: the one plain title and the one drawing
 * its card gets, on every client. Read from what the request already carries (a
 * command, a path, a tool's name, an MCP server), so a new provider's card gets
 * both with no work of its own. `buildToolApprovalAgentCard` puts the answer on
 * the descriptor; the clients only draw it (`ApprovalArt` in
 * `promptCardArt.tsx`, `WorkApprovalArt` on the iPhone).
 *
 * It is only shown. Nothing is allowed, denied or remembered from it.
 */
import { mcpCatalogueEntry } from "./mcpCatalogue";

/** The drawing: a terminal, a page over a bin, a page and a pencil, a page, a folder, a browser, an app, a screen, or who asks. */
export const APPROVAL_ABOUT_KINDS = ["command", "delete", "edit", "read", "folder", "web", "app", "screen", "agent"] as const;
export type ApprovalAboutKind = (typeof APPROVAL_ABOUT_KINDS)[number];

export type ApprovalAbout = {
  kind: ApprovalAboutKind;
  /** The one word the drawing carries: the program, the file's name, the site. Never a secret or a whole command. */
  label?: string | null;
};

export type ApprovalSubject = {
  about: ApprovalAbout;
  /** What the agent wants, after its name: "wants to run a command". Null: the request does not say. */
  wants: string | null;
  serverName: string | null;
};

type Known = { kind: ApprovalAboutKind; wants: string | ((files: number) => string) };

const files = (verb: string) => (count: number): string => (count > 1 ? `wants to ${verb} ${count} files` : `wants to ${verb} a file`);
const COMMAND: Known = { kind: "command", wants: "wants to run a command" };
const DELETE: Known = { kind: "delete", wants: files("delete") };
const EDIT: Known = { kind: "edit", wants: files("change") };
const READ: Known = { kind: "read", wants: files("read") };
const FOLDER: Known = { kind: "folder", wants: "wants to look in a folder" };
const FIND: Known = { kind: "folder", wants: "wants to search your files" };
const PAGE: Known = { kind: "web", wants: "wants to open a web page" };
const SCREEN: Known = { kind: "screen", wants: "wants to control your computer" };

/** Every provider's own word for a tool or a kind of request, without case, spaces or marks. */
const KNOWN: ReadonlyMap<string, Known> = new Map(([
  [COMMAND, "bash shell powershell pwsh terminal command execute exec runcommand runshellcommand runterminalcmd"],
  [DELETE, "delete deletefile remove removefile"],
  [EDIT, "edit editfile multiedit notebookedit write writefile create createfile applypatch patch replace strreplace searchreplace fileaccess"],
  [{ kind: "edit", wants: files("move") }, "move movefile rename"],
  [READ, "read readfile view viewfile"],
  [FOLDER, "ls list listdir listdirectory"],
  [{ kind: "folder", wants: "wants to work in another folder" }, "externaldirectory"],
  [FIND, "glob grep search semsearch semanticsearch codebasesearch findfiles"],
  [PAGE, "fetch webfetch fetchurl url"],
  [{ kind: "web", wants: "wants to search the web" }, "web websearch googlewebsearch"],
  [{ kind: "web", wants: "wants to use the internet" }, "network"],
  [SCREEN, "computer computeruse computercontrol"],
  [{ kind: "agent", wants: "wants to start a subagent" }, "task agent subagent spawnagent"],
  [{ kind: "agent", wants: "wants to start on its plan" }, "exitspecmode exitplanmode"],
  [{ kind: "agent", wants: "wants to save a memory" }, "memory"],
  [{ kind: "agent", wants: "wants to use a skill" }, "skill"],
] as Array<[Known, string]>).flatMap(([known, names]) => names.split(" ").map((name): [string, Known] => [name, known])));

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const known = (name: string | null): Known | null => (name ? KNOWN.get(name.toLowerCase().replace(/[^a-z]/g, "")) ?? null : null);

/** `mcp__linear__create_issue`, `mcp:linear:create_issue`, Droid's `linear___create_issue`, and Cursor's `MCP:create_issue`, whose server stands elsewhere. */
function mcpTool(name: string | null): { server: string | null; tool: string } | null {
  const match = name?.match(/^mcp__(.+?)__(.+)$/i) ?? name?.match(/^mcp:([^:]+):(.+)$/i) ?? name?.match(/^(.+?)___(.+)$/);
  if (match) return { server: match[1]!, tool: match[2]! };
  const alone = name?.match(/^mcp:(.+)$/i);
  return alone ? { server: null, tool: alone[1]! } : null;
}

/** A command as its parts run: what a shell gets with `-c` is opened; any other quoted words, and the text of a `<<EOF`, are left out. */
function commandParts(command: string): string[] {
  const open: string[] = [];
  const bare = command.replace(/<<-?\s*(["']?)(\w+)\1[\s\S]*?\n[ \t]*\2(?=\s|$)/g, "").replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_whole, double: string | undefined, single: string | undefined, at: number, all: string) => {
    if (/(?:^|\s)[-/](?:[a-z]*c|command)\s*$/i.test(all.slice(Math.max(0, at - 40), at))) open.push(double ?? single ?? "");
    return "''";
  });
  return [...open.flatMap(commandParts), ...bare.split(/&&|\|\||[;|&\n()`]/)];
}

/** Enough of a command to say what it is about; the card itself shows all of it. */
const READ_COMMAND_MAX_CHARS = 50_000;

/** What comes before the program itself: `FOO=1`, `sudo -u root`, `xargs -0`, `cmd /c`, `powershell -NoProfile -Command`. */
const BEFORE_PROGRAM = /^\s*(?:(?:[a-z_]\w*=\S*|sudo(?:\s+-[ugh]\s+[^-\s]\S*|\s+-\S+)*|env|command|time|nohup|then|do|else|xargs(?:\s+-\S+)*|cmd(?:\.exe)?(?:\s+\/\S+)+|(?:powershell|pwsh)(?:\.exe)?(?:\s+-(?!c(?:ommand)?\s)\S+(?:\s+[^-\s]\S*)?)*\s+-c(?:ommand)?)\s+)*/i;

/** True for a command that says it deletes files: `rm`, `del`, `Remove-Item`, `find … -delete`, `git clean`. */
function deletesFiles(parts: readonly string[]): boolean {
  return parts.some((part) => {
    const run = part.replace(BEFORE_PROGRAM, "");
    return /^(?:\S*[\\/])?(?:rm|rmdir|rd|unlink|shred|del|erase|remove-item|ri)(?:\.exe)?(?:\s|$)/i.test(run)
      || /^(?:\S*\/)?find\s.*(?:\s-delete\b|-exec\s+(?:\S*\/)?rm\s)/i.test(run)
      || gitDeletes(run);
  });
}

/** `git clean` and `git rm`, but not their dry run (`-n`), which only lists the files. What follows `-e` or `--` is a name, not an option. */
function gitDeletes(run: string): boolean {
  const options = run.match(/^git(?:\.exe)?\s+(?:-(?:c|-git-dir|-work-tree)\s+[^-\s]\S*\s+|-\S+\s+)*(?:clean|rm)(?=\s|$)(.*)/is)?.[1];
  if (options === undefined) return false;
  const own = options.split(/\s--(?=\s|$)/)[0]!.replace(/\s(?:-[a-z]*e|--exclude)\s+\S+/gi, "");
  return !/\s(?:--dry-run|-[dfiqrx]*n[dfinqrx]*)(?=\s|$)/i.test(own) || /\s--no-dry-run\b/.test(own);
}

/** The program a command runs first, for the terminal's one line. */
function programOf(parts: readonly string[]): string | null {
  for (const part of parts) {
    const program = part.replace(BEFORE_PROGRAM, "").match(/^\S+/)?.[0].split(/[\\/]/).pop();
    if (program && /^[a-z][\w.+-]{0,13}$/i.test(program) && !/^(?:cd|bash|zsh|sh|cmd|cmd\.exe|powershell|pwsh)$/i.test(program)) return program;
  }
  return null;
}

const baseName = (path: string): string => path.replace(/[\\/]+\*?$/, "").split(/[\\/]/).pop() || path;

function hostOf(url: string | null): string | null {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, "") || null : null;
  } catch {
    return null;
  }
}

/** The title and the drawing of an approval, from the request's own metadata and what the card already read from it. */
export function approvalSubject(meta: Record<string, unknown> | undefined, read: { command: string | null; paths: readonly string[]; tool: string | null; words?: string | null }): ApprovalSubject {
  // Where each provider keeps what its call was given: Claude and the ACP agents, Cursor and Droid, Copilot, Muse.
  const given = [meta?.input, meta?.toolInput, meta?.request, meta?.subject].flatMap((value) => record(value) ?? []);
  const field = (...names: string[]): string | null => {
    for (const from of given as Record<string, unknown>[]) for (const name of names) {
      const value = text(from[name]);
      if (value) return value;
    }
    return null;
  };
  const raw = record(meta?.raw);
  // Pi's own gate names the tool it holds as the ask's source.
  const tool = read.tool ?? field("toolName") ?? (meta?.origin === "approval" ? text(meta.sourceId) : null);
  // That gate's words are the command or the path itself; an extension's own question is prose.
  const held = meta?.origin === "approval" ? text(read.words) : null;
  const mcp = mcpTool(tool);
  const serverName = mcp?.server ?? text(meta?.serverName) ?? field("serverName") ?? text(raw?.mcp_server_name) ?? text(raw?.mcpServerName);
  if (mcp && !serverName) return { about: { kind: "app" }, wants: `wants to use ${mcp.tool}`, serverName: null };
  if (serverName) {
    const name = mcpCatalogueEntry(serverName)?.name ?? serverName;
    const toolName = mcp?.tool ?? tool;
    return known(serverName) === SCREEN
      ? { about: { kind: "screen" }, wants: "wants to control your computer", serverName }
      : { about: { kind: "app" }, wants: toolName && toolName !== serverName ? `wants to use ${toolName} in ${name}` : `wants to use ${name}`, serverName };
  }

  const resources = Array.isArray(meta?.resources) ? meta.resources.filter((entry): entry is string => typeof entry === "string") : [];
  // A tool's own name says more than the provider's kind for it ("Delete" is a write to Cursor).
  const what = [tool, text(meta?.toolKind), field("kind"), text(meta?.type), text(meta?.risk)].map(known).find((entry) => entry !== null) ?? null;
  // OpenCode lists the commands themselves.
  const command = read.command ?? field("command", "cmd", "CommandLine") ?? (what === COMMAND ? resources.join("\n") || held : null);
  if (command && (!what || what === COMMAND || what === DELETE)) {
    const parts = commandParts(command.slice(0, READ_COMMAND_MAX_CHARS));
    return deletesFiles(parts)
      ? { about: { kind: "delete" }, wants: "wants to run a command that deletes files", serverName: null }
      : { about: { kind: "command", label: programOf(parts) }, wants: COMMAND.wants as string, serverName: null };
  }

  const one = field("file_path", "filePath", "path", "fileName", "notebook_path") ?? (held && !/^\{|\n/.test(held) ? held : null);
  const paths = read.paths.length ? read.paths : one ? [one] : resources;
  // Codex names no tool for a file change: its request carries the folder it asks for.
  const found = what ?? (meta && "grantRoot" in meta ? EDIT : null);
  if (found) {
    const about = found === READ && /[\\/]$/.test(paths[0] ?? "") ? FOLDER : found;
    const label = about.kind === "web"
      ? hostOf(field("url") ?? resources[0] ?? null) ?? field("host")
      : about.kind === "agent" || about.kind === "command" || paths.length !== 1 ? null : baseName(paths[0]!);
    return {
      about: { kind: about.kind, ...(label ? { label: label.slice(0, 80) } : {}) },
      wants: typeof about.wants === "string" ? about.wants : about.wants(paths.length),
      serverName: null,
    };
  }
  if (record(meta?.permissions)) return { about: { kind: "agent" }, wants: "wants more access", serverName: null };
  return { about: { kind: "agent" }, wants: tool ? `wants to use ${tool}` : null, serverName: null };
}

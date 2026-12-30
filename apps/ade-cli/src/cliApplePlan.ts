import fs from "node:fs";
import path from "node:path";
import { CliToolError, isActionRecord } from "./lib/cliActionResult";
import { isLocalProjectId } from "./services/projects/accountProjectSelector";
import { ProjectRegistry } from "./services/projects/projectRegistry";
import { asString, resolveCliPathArg } from "./lib/cliRequest";
import { nearestFlag } from "./cliStrictFlags";
import {
  APPLE_PLAN_SEVERAL_APPS,
  APPLE_PLAN_WAITING_LINE,
  ASC_WEB_SESSION_NOTE,
  isMobilePlanIntent,
  MOBILE_PLAN_INTENTS,
  type MobilePlan,
  type MobilePlanIntent,
} from "../../desktop/src/shared/applePlan";
import { BRAND } from "../../desktop/src/shared/brand";
import { quotePrintedWord } from "../../desktop/src/shared/shell";

/**
 * Dedicated CLI module for `daex apple plan <preview|my-iphone|share|ship|test> [--ask]`
 * (and alias `daex expo plan ...`). Kept separate from `cli.ts` so merge
 * conflicts stay near zero across parallel Mobile v2 lanes.
 */

export type ApplePlanParsedArgs = {
  intent: MobilePlanIntent;
  ask: boolean;
  targetPreference?: string;
  path: string | null;
  projectRoot?: string;
  laneId: string | null;
  planId: string | null;
  timeoutMs: number | null;
  /** `ship`: the Xcode scheme and build configuration to archive. */
  scheme?: string;
  configuration?: string;
  /** The person asked to change a remembered choice: show the card again. */
  change: boolean;
  /** What the agent wants the device for, shown on the card. */
  why: string | null;
  help: boolean;
};

const PLAN_LEADING_VALUE_FLAGS = new Set([
  "--workspace-root",
  "--lane",
  "--lane-id",
  "--path",
  "--plan",
  "--project-root",
  "--root",
  "--machine",
  "--target",
  "-m",
  "--machine-project",
  "--timeout-ms",
  "--why",
  "--scheme",
  "--configuration",
]);

/** Every flag `apple plan` takes, for the did-you-mean on a typo. */
const PLAN_FLAGS = ["--ask", "--change", "--why", "--here", "--target", "--machine", "--path", "--project-root", "--root", "--workspace-root", "--lane", "--lane-id", "--plan", "--timeout-ms", "--scheme", "--configuration", "--help", "--json", "--text"];

export function applePlanHelpText(): string {
  return [
    `${BRAND.NAME} — Apple & Mobile Capability Planner`,
    "",
    "Usage:",
    `  $ ${BRAND.CLI} apple plan <preview|my-iphone|share|ship|test> [--ask] [--json|--text]`,
    `  $ ${BRAND.CLI} expo plan <preview|my-iphone|share|ship|test> [--ask] [--json|--text]`,
    "",
    "Options:",
    "  --ask             If a real choice or credit cost is involved, post a clean question card and wait for the pick.",
    "                    A remembered choice (\"Use this next time\") runs without a card; the chat shows a receipt",
    "  --change          With --ask: the person wants to change a remembered choice, so show the card again",
    '  --why "<text>"    What you need it for, in a few plain words. The person reads it on the card',
    "  --target <machine|here>  Preview or test on a named Mac or here (alias --machine).",
    "                    The person's pick wins. Only --ask can open a device picker.",
    "  --scheme <name>, --configuration <name>",
    "                    ship: what to archive, when it is not the default scheme with Release.",
    "                    The card names it and the release command carries it",
    "  --here            Accepted: a plan always runs on this computer",
    "  --path <dir>      The app folder. With several apps in the repository, choose the one your task is about",
    "  --project-root <dir>  Plan this app folder: in the lane, or your own folder outside the project",
    "                    (an agent on this computer; never another lane's worktree or another DAEX project).",
    "                    Run from an app folder outside the lane, the plan uses that folder.",
    "  --lane <id>       Lane ID (defaults to current chat/worktree lane)",
    "  --plan <planId>   Check whether a previous plan is still fresh (`plan_stale` + fresh plan if facts changed)",
    "  --timeout-ms <ms> How long `--ask` waits for a pick (default 25 seconds for preview and test, 90 for",
    "                    the others). The card stays open either way. With no answer by then: pick nothing,",
    "                    carry on with other work, and the person's pick arrives in the chat by itself",
    "  --json | --text   Machine-readable MobilePlan JSON or compact human summary (one, not both)",
    "",
    "Exit codes:",
    "  0  A route was chosen, the person said Not now, or the plan needs no answer",
    "  3  Waiting for the saved computer, the person's answer, or the card closed unanswered.",
  ].join("\n");
}

/**
 * True when a top-level `daex apple plan ...` or `daex expo plan ...` command
 * is being invoked. Used by `cli.ts` to ensure `plan` always runs on the chat's
 * own brain instead of being hijacked by `ios@cloud` or waking a sleeping box.
 */
export function isApplePlanCommand(command: readonly string[]): boolean {
  const first = command[0]?.toLowerCase() ?? "";
  if (first !== "apple" && first !== "expo" && first !== "ios" && first !== "ios-sim" && first !== "simulator") {
    return false;
  }
  const rest = command.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (token === "--") break;
    if (token.startsWith("-")) {
      if (!token.includes("=") && PLAN_LEADING_VALUE_FLAGS.has(token)) {
        i += 1;
      }
      continue;
    }
    const verb = token.toLowerCase();
    // A share preview is a read-only plan as well. Refuse explicit machine
    // selection before device routing can strip it or wake a remote host.
    if (verb !== "plan" && !(verb === "share" && rest.includes("--dry-run"))) return false;
    const override = rest.find((arg) => /^(?:--machine-project|-m|--all-machines)(?:=|$)/.test(arg)
      || (verb !== "plan" && /^--machine(?:=|$)/.test(arg)));
    if (override) throw new Error(`Apple ${verb === "plan" ? "plan" : "share preview"} runs here. Omit ${override.split("=")[0]}.`);
    return true;
  }
  return false;
}

/** Keep the plan local. The global machine router must never see a planner preference. */
export function stripApplePlanMachineFlags(command: readonly string[]): string[] {
  return command.map((arg) => arg.replace(/^--machine(?==|$)/, "--target"));
}

/**
 * Extracts the `plan` token and remaining args even when flags precede `plan`
 * (e.g. `daex apple --lane l1 plan preview --ask`). Returns null when `plan`
 * is not the first standalone positional verb.
 */
export function extractApplePlanSubArgs(args: readonly string[]): string[] | null {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") return null;
    if (token.startsWith("-")) {
      if (!token.includes("=") && PLAN_LEADING_VALUE_FLAGS.has(token)) {
        i += 1;
      }
      continue;
    }
    if (token.toLowerCase() !== "plan") return null;
    return [...args.slice(0, i), ...args.slice(i + 1)];
  }
  return null;
}

export function parseApplePlanArgs(
  rawArgs: readonly string[],
  defaults: { laneId?: string | null; chatSessionId?: string | null } = {},
): ApplePlanParsedArgs {
  let intent: MobilePlanIntent | null = null;
  let ask = false;
  let targetPreference: string | undefined;
  let appPath: string | null = null;
  let projectRoot: string | undefined;
  let explicitLane = false;
  let laneId: string | null = defaults.laneId ?? null;
  let planId: string | null = null;
  let timeoutMs: number | null = null;
  let change = false;
  let why: string | null = null;
  let scheme: string | undefined;
  let configuration: string | undefined;
  let help = false;

  const takeValue = (args: readonly string[], idx: number, flag: string): { value: string; nextIdx: number } => {
    const eq = flag.indexOf("=");
    if (eq >= 0) {
      const val = flag.slice(eq + 1);
      if (!val.trim()) throw new Error(`${flag.slice(0, eq)} requires a non-empty value.`);
      return { value: val, nextIdx: idx };
    }
    const next = args[idx + 1];
    if (!next?.trim() || next.startsWith("-")) {
      throw new Error(`${flag} requires a value.`);
    }
    return { value: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = rawArgs[i]!;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--ask") {
      ask = true;
      continue;
    }
    if (token === "--change") {
      change = true;
      continue;
    }
    if (token === "--why" || token.startsWith("--why=")) {
      const taken = takeValue(rawArgs, i, token);
      why = taken.value.trim();
      i = taken.nextIdx;
      continue;
    }
    // Output flags belong to the CLI, which reads them itself: never "unknown" here.
    if (token === "--text" || token === "--json") continue;
    // A plan always runs on this computer, so `--here` (an action's "use this
    // computer once") is accepted and changes nothing.
    if (token === "--here") continue;
    if (/^--(?:target|machine)(?:=|$)/.test(token)) {
      if (targetPreference) throw new Error("Pass one --target or --machine.");
      const taken = takeValue(rawArgs, i, token);
      targetPreference = taken.value.trim();
      i = taken.nextIdx;
      continue;
    }
    // `--workspace-root` names the folder to plan too (a Windows agent's habit of the global flag).
    if (/^--(?:root|project-root|workspace-root)(?:=|$)/.test(token)) {
      if (projectRoot) throw new Error("Pass one --project-root.");
      const taken = takeValue(rawArgs, i, token);
      projectRoot = taken.value.trim();
      // A --machine alias can bypass the outer CLI's local ID lookup. Plans
      // always use this machine's registry, including moves and folder precedence.
      if (isLocalProjectId(projectRoot) && !fs.existsSync(resolveCliPathArg(projectRoot))) {
        const record = new ProjectRegistry().getFollowingMoves(projectRoot);
        if (!record) throw new Error(`No local project or folder named ${projectRoot}. Run ${BRAND.CLI} projects list to see project IDs.`);
        projectRoot = record.rootPath;
      }
      i = taken.nextIdx;
      continue;
    }
    if (token === "--path" || token.startsWith("--path=")) {
      if (appPath) throw new Error("Pass one --path.");
      const taken = takeValue(rawArgs, i, token);
      appPath = taken.value.trim() || null;
      i = taken.nextIdx;
      continue;
    }
    if (token === "--lane" || token === "--lane-id" || token.startsWith("--lane=") || token.startsWith("--lane-id=")) {
      const taken = takeValue(rawArgs, i, token);
      if (explicitLane) throw new Error("Pass one --lane.");
      explicitLane = true;
      laneId = taken.value.trim();
      i = taken.nextIdx;
      continue;
    }
    if (token === "--plan" || token.startsWith("--plan=")) {
      const taken = takeValue(rawArgs, i, token);
      planId = taken.value.trim() || null;
      i = taken.nextIdx;
      continue;
    }
    if (token === "--timeout-ms" || token.startsWith("--timeout-ms=")) {
      const taken = takeValue(rawArgs, i, token);
      const parsed = Number(taken.value);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error("--timeout-ms must be a positive number.");
      }
      timeoutMs = Math.round(parsed);
      i = taken.nextIdx;
      continue;
    }
    if (/^--(?:scheme|configuration)(?:=|$)/.test(token)) {
      const taken = takeValue(rawArgs, i, token);
      if (token.startsWith("--scheme")) scheme = taken.value.trim();
      else configuration = taken.value.trim();
      i = taken.nextIdx;
      continue;
    }
    if (token.startsWith("-")) {
      const name = token.split("=")[0]!;
      const near = nearestFlag(name, PLAN_FLAGS);
      throw new Error(`Unknown option '${name}' for '${BRAND.CLI} apple plan'.${near ? ` Did you mean ${near}?` : ""} Run \`${BRAND.CLI} help apple plan\` for its flags.`);
    }
    const lower = token.toLowerCase();
    if (!intent) {
      if (lower === "run" || lower === "launch") {
        process.stderr.write(`daex apple plan ${lower} is an alias. Use preview: daex apple plan preview\n`);
        intent = "preview";
        continue;
      }
      if (!isMobilePlanIntent(lower)) {
        const near = nearestFlag(lower, MOBILE_PLAN_INTENTS);
        throw new Error(`Unknown plan intent '${token}'.${near ? ` Did you mean ${near}?` : ""} Expected one of: ${MOBILE_PLAN_INTENTS.join(", ")}.`);
      }
      intent = lower;
    } else {
      // A flag typed without its dashes (`ask`, `text`) or a second intent.
      const nearFlag = isMobilePlanIntent(lower) ? null : nearestFlag(`--${lower.replace(/^-+/, "")}`, PLAN_FLAGS);
      const hint = isMobilePlanIntent(lower)
        ? " A plan takes one intent."
        : nearFlag ? ` Did you mean ${nearFlag}?` : "";
      throw new Error(`Unexpected extra argument '${token}'.${hint} Usage: ${BRAND.CLI} apple plan <${MOBILE_PLAN_INTENTS.join("|")}> [--ask]`);
    }
  }

  if (targetPreference && intent && intent !== "preview" && intent !== "test") {
    throw new Error("--target and --machine select a simulator for preview or test only.");
  }
  if ((scheme || configuration) && intent !== "ship" && !help) {
    throw new Error(`--scheme and --configuration choose what \`${BRAND.CLI} apple plan ship\` archives. For a simulator, pass them to ${BRAND.CLI} apple launch.`);
  }
  return {
    intent: intent ?? "preview",
    ask,
    ...(targetPreference ? { targetPreference } : {}),
    ...(scheme ? { scheme } : {}),
    ...(configuration ? { configuration } : {}),
    path: appPath,
    ...(projectRoot ? { projectRoot } : {}),
    laneId,
    planId,
    timeoutMs,
    change,
    why,
    help,
  };
}

function formatArgv(argv: readonly string[]): string {
  return argv.map((part) => quotePrintedWord(part)).join(" ");
}

const CHOSEN_SOURCE_NOTES: Partial<Record<string, string>> = {
  "user-card": " (the person picked this on the card)",
  "saved-pref": " (the person's saved pick; the chat shows it)",
  auto: " (the free, ready choice; the chat shows it with Change)",
};

/** Preview and test ask where iPhone work runs (`services/devicePicks`), not which route to take. */
const isDeviceIntent = (intent: MobilePlanIntent | undefined): boolean => intent === "preview" || intent === "test";

export function formatApplePlanText(raw: unknown): string {
  if (!raw || typeof raw !== "object") return String(raw ?? "");
  const plan = raw as Partial<MobilePlan>;
  const lines: string[] = [];

  // Several apps, none named: a choice for the agent, not a failure and not a question for the person.
  if (plan.block?.code === APPLE_PLAN_SEVERAL_APPS) {
    lines.push(`[CHOOSE APP] ${plan.intent ?? "preview"}`, plan.why ?? plan.block.message, ...plan.block.nextSteps, "");
    for (const option of plan.options ?? []) {
      lines.push(`  ${option.subtitle}`, ...option.steps.map((step) => `  $ ${formatArgv(step.argv)}`));
    }
    return lines.join("\n");
  }

  if (plan.stale?.code === "plan_stale") {
    lines.push(`Plan stale (${plan.stale.requestedPlanId}): ${plan.stale.message}`);
  }

  const modeTag = plan.mode ? plan.mode.toUpperCase() : "PLAN";
  lines.push(`[${modeTag}] ${plan.intent ?? "preview"} (${plan.planId ?? "unknown"})`);
  if (plan.facts) {
    const { host, app } = plan.facts;
    lines.push(`Planning on ${host.machineName || host.machineKey || "this machine"} · ${app.root ?? "No project"}`);
  }
  if (plan.mode === "wait") {
    lines.push(plan.answerWait?.message ?? `${plan.why} Nothing ran. This plan isn't watching the computer. Retry when it has room, or use --ask in a DAEX chat to wait automatically.`);
    return lines.join("\n");
  }
  if (plan.why) lines.push(plan.why);

  if (plan.intent === "ship") lines.push(ASC_WEB_SESSION_NOTE);

  if (plan.block) {
    lines.push("");
    lines.push(`Blocked (${plan.block.code}): ${plan.block.message}`);
    for (const step of plan.block.nextSteps ?? []) {
      lines.push(`  - ${step}`);
    }
    return lines.join("\n");
  }

  const chosenOption = plan.chosen?.optionId
    ? (plan.options ?? []).find((o) => o.id === plan.chosen?.optionId) ?? null
    : null;

  if (plan.answerWait) {
    lines.push("");
    if (isDeviceIntent(plan.intent) && plan.answerWait.message) {
      // The card holds device work only: its own words say what to do meanwhile.
      lines.push(plan.answerWait.message);
    } else if (plan.answerWait.state === "waiting") {
      // The choice is the person's: nothing is taken for them, free or paid.
      lines.push("Waiting for the person's answer. The card stays open in the chat; nothing ran.");
      lines.push("Pick nothing and open no other card. End your turn now with one short line:");
      lines.push(`  "${APPLE_PLAN_WAITING_LINE}."`);
      lines.push("Their pick arrives in this chat as a message with the command to continue.");
    } else {
      lines.push(`${plan.answerWait.message || "No answer. The card closed without a pick and nothing ran."} Ask the person in the chat before planning again.`);
    }
    return lines.join("\n");
  }

  if (plan.chosen?.declined) {
    lines.push("");
    lines.push(isDeviceIntent(plan.intent) && plan.why ? plan.why : "The person chose Not now. Nothing ran.");
    return lines.join("\n");
  }

  if (plan.checklist?.length) {
    lines.push("");
    lines.push("Before it can upload:");
    for (const check of plan.checklist) {
      lines.push(`  [${check.ok ? "ok" : "open"}] ${check.label}${!check.ok && check.fixOptionId ? ` (fix: ${check.fixOptionId})` : ""}`);
    }
  }

  if (chosenOption) {
    lines.push("");
    const source = plan.chosen?.source;
    const sourceNote = (source && CHOSEN_SOURCE_NOTES[source]) ?? (plan.chosen?.remembered ? " (saved)" : "");
    lines.push(`Chosen: ${chosenOption.label}${sourceNote}`);
    if (source === "user-card" || source === "saved-pref") {
      // An agent read "Chosen" as DAEX's default and asked the person again
      // with its own question box, then asked a second time before publishing.
      lines.push("That pick is the person's approval for these steps, publishing included. Don't ask again or open your own question; run the steps now.");
    }
    if (plan.chosen?.recentPick) {
      // An agent whose step failed planned again with --ask and the person
      // had to pick the same thing twice.
      lines.push("They picked it minutes ago in this chat. If it failed, fix that failure and run the steps again; plan with --change only if they ask for something else.");
    }
    if (chosenOption.steps.length > 0) {
      lines.push("Next steps:");
      for (const step of chosenOption.steps) {
        lines.push(`  ${step.label}`, `  $ ${formatArgv(step.argv)}`);
      }
    }
    for (const caveat of chosenOption.caveats) {
      lines.push(`Note: ${caveat}`);
    }
    if (plan.chosen?.source === "saved-pref" || plan.chosen?.source === "auto") {
      // Rerunning the same --ask command picks the same option again.
      lines.push(`If the person asks to change it, run this plan again with --change --ask.`);
    }
  } else if ((plan.options ?? []).length > 0) {
    lines.push("");
    lines.push("Options (explain them in plain words if asked; never pick for the person):");
    for (const opt of plan.options ?? []) {
      const rec = opt.recommended ? " (Recommended)" : "";
      const off = opt.unavailable ? ` [not ready: ${opt.unavailable}]` : "";
      lines.push(`  - [${opt.id}] ${opt.label}${rec}${off} — ${opt.subtitle}`);
      for (const step of opt.unavailable ? opt.setup ?? [] : []) lines.push(`    setup: ${step}`);
      for (const caveat of opt.caveats ?? []) lines.push(`    ${caveat}`);
    }
    lines.push(`Fallback (headless): ${plan.fallbackOptionId ?? "stop"}`);
  }

  return lines.join("\n");
}

/** Exit 3 if waiting on the computer or a card, including read-only plans. */
export function applePlanExitCode(this: { steps: readonly { params?: unknown }[] } | void, raw: unknown): number {
  const value = raw && typeof raw === "object" && "result" in raw && !("planId" in raw)
    ? (raw as { result: unknown }).result : raw;
  const inner = value && typeof value === "object" && "result" in value && !("planId" in value)
    ? (value as { result: unknown }).result : value;
  // The full CLI calls this on the execution plan before returning either
  // JSON or text. A compatible older brain can ignore a new request field
  // and return a previously authorized paid choice. Never print those steps.
  const params = this?.steps?.[0]?.params;
  const call = isActionRecord(params) ? params.arguments : null;
  const requested = isActionRecord(call) && isActionRecord(call.args) ? call.args.targetPreference : null;
  if (requested && (!isActionRecord(inner) || inner.targetPreference !== requested)) {
    throw new CliToolError("The Apple planner did not confirm this target. Update the planning machine before using --target or --machine.", {});
  }
  // The same older brain would print a release of the default scheme.
  const args = isActionRecord(call) && isActionRecord(call.args) ? call.args : {};
  const build = isActionRecord(inner) && isActionRecord(inner.build) ? inner.build : {};
  if ((args.scheme && build.scheme !== args.scheme) || (args.configuration && build.configuration !== args.configuration)) {
    throw new CliToolError("The Apple planner did not confirm this scheme or configuration. Update the planning machine before using --scheme or --configuration.", {});
  }
  return isActionRecord(inner) && (inner.mode === "wait" || inner.answerWait) ? 3 : 0;
}

/** Bind paths and claims once for both the bundled read and the full CLI. */
export function applePlanActionArgs(parsedPlan: ApplePlanParsedArgs, globalProjectRoot: string | null) {
  const effectiveLaneId = parsedPlan.laneId ?? asString(process.env.ADE_LANE_ID) ?? null;
  const projectRoot = parsedPlan.projectRoot ?? globalProjectRoot;
  // Keep monorepo paths lane-relative even from inside an app. A leading
  // dot segment explicitly selects the shell cwd unless a base was named.
  const appPath = parsedPlan.path && /^\.{1,2}(?:[\\/]|$)/.test(parsedPlan.path) && !parsedPlan.laneId && !projectRoot
    ? resolveCliPathArg(parsedPlan.path) : parsedPlan.path;
  // The shell's folder is a hint, inside the lane or out of it: the brain plans
  // an app folder outside the lane only when this caller may name one, and
  // otherwise plans the lane and says which folder it used.
  // A relative `--path` from a shell outside the lane is relative to that
  // shell's folder: the cwd goes too, and the brain uses it only then.
  const useCwd = (!appPath || !path.isAbsolute(appPath)) && !parsedPlan.laneId;
  const chatSessionId = asString(process.env.ADE_CHAT_SESSION_ID) ?? asString(process.env.DAEX_CHAT_SESSION_ID);
  return {
    intent: parsedPlan.intent,
    ask: parsedPlan.ask,
    ...(parsedPlan.targetPreference ? { targetPreference: parsedPlan.targetPreference } : {}),
    ...(parsedPlan.scheme ? { scheme: parsedPlan.scheme } : {}),
    ...(parsedPlan.configuration ? { configuration: parsedPlan.configuration } : {}),
    ...(appPath ? { path: appPath } : {}),
    ...(projectRoot ? { projectRoot: resolveCliPathArg(projectRoot) } : useCwd ? { cwd: process.cwd() } : {}),
    ...(effectiveLaneId ? { laneId: effectiveLaneId } : {}),
    ...(chatSessionId ? { chatSessionId } : {}),
    ...(parsedPlan.planId ? { planId: parsedPlan.planId } : {}),
    ...(parsedPlan.timeoutMs ? { timeoutMs: parsedPlan.timeoutMs } : {}),
    ...(parsedPlan.change ? { change: true } : {}),
    ...(parsedPlan.why ? { why: parsedPlan.why } : {}),
  };
}

/** `daex verify …`: DAEX Verify, reviews of pull requests, through the project's brain. */
import {
  CliUsageError,
  HELP_BY_COMMAND,
  actionStep,
  asString,
  derivedActionStep,
  firstPositional,
  isRecord,
  readIntOption,
  readValue,
  renderTable,
  requireValue,
  topLevelHelpText,
  unwrapActionEnvelope,
  type CliPlan,
  type JsonObject,
} from "./cli";

/** Whether the review left something unchecked, so that no bug found is no clean result. */
const leftSomething = (run: JsonObject): boolean =>
  rows(run.steps).some((step) => step.status === "failed" && ["detectives", "scientist", "judge"].includes(asString(step.id) ?? ""));

const VERIFY_DOMAIN = "verify";

const record = (value: unknown): JsonObject => (isRecord(value) ? value : {});
/** Why an optional step failed, as the CLI keeps it, or null when it answered. */
const stepError = (value: unknown): string | null => (record(value).ok === false ? asString(record(value).error) ?? "unknown" : null);
const rows = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const at = (value: unknown): string => (typeof value === "number" ? new Date(value).toISOString().slice(0, 16).replace("T", " ") : "-");

function statusText(result: unknown): string {
  const { engine, home, homeError } = record(result);
  const here = record(engine);
  const name = asString(here.repo);
  const saved = rows(record(home).repos).find((entry) => asString(entry.repo)?.toLowerCase() === name?.toLowerCase());
  const running = rows(here.running);
  return [
    name ? `${name}: ${saved ? (record(saved.config).enabled === true ? "Verify is on" : "Verify is off") : homeError ? "its settings could not be read" : "not set up"}.` : "This project has no GitHub repository.",
    homeError ? `DAEX's server did not answer: ${asString(homeError) ?? "unknown"}` : null,
    here.signedIn === true ? null : "Nobody is signed in to DAEX on this computer.",
    saved ? (here.watching === true ? "This computer runs its reviews." : "Another computer runs its reviews.") : null,
    saved ? `Open bugs: ${String(saved.openFindings ?? 0)}. Test start: ${asString(record(saved.snapshot).health) ?? "none"}.` : null,
    ...running.map((run) => `Reviewing #${String(run.prNumber)} (${asString(run.step) ?? "starting"}), run ${asString(run.runId) ?? "?"}.`),
    asString(here.problem) ? `The last check for work failed: ${asString(here.problem)}` : null,
  ].filter(Boolean).join("\n");
}

const runLine = (run: JsonObject): string => `#${String(run.prNumber ?? "?")} ${asString(run.prTitle) ?? ""} · ${asString(run.status) ?? "?"}`;

function runText(result: unknown): string {
  const { run: rawRun, findings } = record(result);
  const run = record(rawRun);
  return [
    `${asString(run.repo) ?? ""}${runLine(run)}`,
    asString(run.error),
    ...rows(run.steps).map((step) => `  ${asString(step.id) ?? "?"}: ${asString(step.status) ?? "?"}${asString(step.detail) ? `, ${asString(step.detail)}` : ""}`),
    ...rows(findings).flatMap((finding) => [
      "",
      `${asString(finding.severity) ?? "?"} · ${finding.tier === "PROVEN" ? "proven" : "read only"} · ${asString(finding.file) ?? "?"}:${String(finding.line ?? "?")} · ${asString(finding.title) ?? ""}`,
      asString(finding.explanation) ?? "",
      `id: ${asString(finding.id) ?? "?"}`,
    ]),
    ...(rows(findings).length ? [] : ["", run.status === "completed" ? (leftSomething(run) ? "No bugs found, but not everything was checked." : "No bugs found.") : "No findings yet."]),
  ].filter((line) => line !== null && line !== undefined).join("\n");
}

function bootText(result: unknown): string {
  const test = record(result);
  const started = rows(test.tiers).some((tier) => tier.status === "passed");
  return [
    test.ok === true ? (started ? "The project starts." : "The install steps passed. No start command is set, so no app was started.") : "The project did not start.",
    asString(test.detail),
    ...rows(test.tiers).map((tier) => `  ${asString(tier.tier) ?? "?"}: ${asString(tier.status) ?? "?"}${asString(tier.detail) ? `, ${asString(tier.detail)}` : ""}`),
  ].filter(Boolean).join("\n");
}

function repoArg(args: string[]): JsonObject {
  const repo = readValue(args, ["--repo"]);
  return repo ? { repo } : {};
}

function prNumberOf(args: string[]): number {
  const raw = requireValue(readValue(args, ["--pr"]) ?? firstPositional(args), "pull request number").replace(/^#/, "");
  const number = Number(raw);
  if (!Number.isSafeInteger(number) || number < 1) throw new CliUsageError(`'${raw}' is not a pull request number.`);
  return number;
}

export function buildVerifyPlan(args: string[]): CliPlan {
  const subcommand = firstPositional(args) ?? "status";
  if (subcommand === "help") return { kind: "help", text: HELP_BY_COMMAND.verify ?? topLevelHelpText() };
  if (subcommand !== "enable" && readValue(args, ["--machine-key"])) throw new CliUsageError("--machine-key only goes with `daex verify enable`. A review runs on the computer set there.");
  const one = (label: string, action: string, input: JsonObject, formatText: (result: unknown) => string): CliPlan =>
    ({ kind: "execute", label: `verify ${label}`, steps: [actionStep("result", VERIFY_DOMAIN, action, input)], formatText });

  if (subcommand === "status") {
    return {
      kind: "execute", label: "verify status",
      steps: [actionStep("engine", VERIFY_DOMAIN, "getStatus"), { ...actionStep("home", VERIFY_DOMAIN, "home"), optional: true }],
      shapeResult: (values) => {
        const error = stepError(values.home);
        return { engine: unwrapActionEnvelope(values.engine), home: error ? null : unwrapActionEnvelope(values.home) ?? null, ...(error ? { homeError: error } : {}) };
      },
      formatText: statusText,
    };
  }
  if (subcommand === "enable") {
    const repo = repoArg(args);
    const machine = readValue(args, ["--machine-key"]);
    return {
      kind: "execute", label: "verify enable",
      steps: [
        actionStep("engine", VERIFY_DOMAIN, "getStatus"),
        derivedActionStep("result", VERIFY_DOMAIN, "saveRepo", (values) => {
          const machineKey = machine ?? asString(record(unwrapActionEnvelope(values.engine)).machineKey);
          if (!machineKey) throw new CliUsageError("This computer has no account key yet. Sign in to DAEX first.");
          return { args: { ...repo, config: { enabled: true, computeConfig: { target: { kind: "own_machine", machineKey } } } } };
        }),
      ],
      shapeResult: (values) => unwrapActionEnvelope(values.result),
      formatText: (result) => `Verify is on for ${asString(record(result).repo) ?? "the repository"}.`,
    };
  }
  if (subcommand === "disable") {
    return one("disable", "saveRepo", { ...repoArg(args), config: { enabled: false } }, (result) => `Verify is off for ${asString(record(result).repo) ?? "the repository"}.`);
  }
  if (subcommand === "run") {
    const input = { ...repoArg(args), prNumber: prNumberOf(args) };
    return one("run", "run", input, (result) => {
      const run = record(record(result).run);
      return `${runLine(run)}\nRead it with: daex verify show ${asString(run.id) ?? "<run-id>"} --text`;
    });
  }
  if (subcommand === "runs") {
    const limit = readIntOption(args, ["--limit"], 20) ?? 20;
    const named = readValue(args, ["--repo"]);
    return {
      kind: "execute", label: "verify runs", steps: [...(named ? [] : [actionStep("engine", VERIFY_DOMAIN, "getStatus")]), actionStep("result", VERIFY_DOMAIN, "home")],
      shapeResult: (values) => {
        const repo = (named ?? asString(record(unwrapActionEnvelope(values.engine)).repo))?.toLowerCase();
        return rows(record(unwrapActionEnvelope(values.result)).recentRuns).filter((run) => !repo || asString(run.repo)?.toLowerCase() === repo).slice(0, limit);
      },
      formatText: (result) => renderTable(["run", "repository", "pr", "status", "started", "title"],
        rows(result).map((run) => [run.id, run.repo, `#${String(run.prNumber)}`, run.status, at(run.startedAt ?? run.createdAt), run.prTitle]), "No reviews yet.", { fullColumns: ["run"] }),
    };
  }
  if (subcommand === "show" || subcommand === "cancel") {
    const runId = requireValue(readValue(args, ["--run"]) ?? firstPositional(args), "run id");
    return subcommand === "show" ? one("show", "getRun", { runId }, runText) : one("cancel", "cancelRun", { runId }, (result) => runLine(record(record(result).run)));
  }
  if (subcommand === "detect") {
    return one("detect", "detectEnvironment", {}, (result) => {
      const found = record(result);
      const recipe = record(found.bootRecipe);
      const commands = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
      return [
        ...commands(found.evidence).map((line) => `- ${line}`),
        ...commands(recipe.install).map((line) => `install: ${line}`),
        asString(recipe.start) ? `start: ${asString(recipe.start)}${typeof recipe.port === "number" ? ` (port ${recipe.port})` : " (no port found)"}` : "Nothing says how the app starts.",
      ].join("\n");
    });
  }
  if (subcommand === "test-boot") return one("test-boot", "testBoot", {}, bootText);
  throw new CliUsageError("verify supports status, enable, disable, run, runs, show, cancel, detect and test-boot.");
}

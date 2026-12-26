import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { T3Request, T3Result, T3Progress, T3Preferences } from "../../../shared/t3Import";
import { MODEL_REGISTRY } from "../../../shared/modelRegistry";
import { matchT3Model, type T3Model } from "../../../shared/t3Model";
import { AdeExpectedError, markExpected } from "../../../shared/expectedError";
import { captureProblem } from "../../../shared/sentry/capture";
import type { T3Saved } from "./t3History";
import { readT3Preferences, t3Directory, type T3History, type T3Read, type T3Page, type T3Plan } from "./t3Source";

type Services = {
  knownRoots(): string[];
  read(request: T3Read): Promise<T3Plan | T3Page>;
  add(roots: string[]): Promise<void>;
  save(root: string, histories: T3History[]): Promise<T3Saved>;
  warn(event: string, details: Record<string, unknown>): void;
  /** Once per import, when it ends. */
  ended(outcome: "completed" | "cancelled" | "failed", copied: number): void;
};

const reviewAgain = () => new AdeExpectedError("Review the import again.", "user");

function compatible(prefs: T3Preferences) {
  const favorites = new Map<string, T3Model>();
  for (const favorite of prefs.favorites ?? []) {
    const match = matchT3Model(favorite, MODEL_REGISTRY);
    if (match) favorites.set(match.modelId, match.t3Model);
  }
  return { ...prefs, favorites: favorites.size ? [...favorites.values()] : undefined };
}

type Review = { plan: T3Plan; token: string; expires: number; owner: number; progress?: T3Progress };

export function createT3Import(services: Services) {
  // Only tickets live in main between preview and confirmation. Never accept
  // a database path, project mapping, thread id or transcript from a window.
  let current: Review | undefined;
  let scanning = false;
  async function apply(plan: T3Plan, progress: T3Progress, roots: string[], chatRoots: ReadonlySet<string>) {
    let step: "check" | "add" | "read" | "save" = "check";
    try {
      for (const root of roots) {
        const reviewed = plan.projects.find(project => project.root === root);
        if (await fs.realpath(root) !== reviewed?.canonical) throw new Error();
        await fs.stat(path.join(root, ".git"));
      }
      if (progress.stopped) return;
      step = "add";
      if (roots.length) await services.add(roots);
      progress.roots = roots;
      if (!chatRoots.size) return;
      for (const project of plan.projects) {
        if (!chatRoots.has(project.root)) continue;
        progress.currentRoot = project.root;
        for (let offset = 0; offset < project.tickets.length;) {
          if (progress.stopped) return;
          const tickets = project.tickets.slice(offset, offset + 64);
          step = "read";
          const page = await services.read({ mode: "page", source: plan.source, tickets, root: project.root });
          if (progress.stopped) return;
          if (!("processed" in page) || !(page.processed > 0 && page.processed <= tickets.length)) throw new Error();
          progress.skipped += page.processed - page.histories.length;
          if (page.histories.length) {
            step = "save";
            const saved = await services.save(project.root, page.histories);
            progress.copied += saved.copied;
            progress.existing += saved.existing;
            progress.skipped += saved.skipped;
            if (saved.failed) throw new Error(saved.failed);
          }
          offset += page.processed;
        }
      }
    } catch (error) {
      services.warn("t3_import.stopped", {
        step, copied: progress.copied, total: progress.total,
        error: error instanceof Error ? error.message : String(error),
      });
      // The step only: the local message can hold a folder name.
      captureProblem("T3 Code import stopped", { fingerprint: ["t3_import", "stopped", step], tags: { area: "t3_import", step } });
      progress.error = "Import paused. Check that the selected projects are available, close T3 Code and retry. Existing copies will be kept.";
    } finally {
      progress.done = true;
      for (const project of plan.projects) project.tickets = [];
      if (progress.skipped) services.warn("t3_import.chats_skipped", { skipped: progress.skipped, total: progress.total });
      services.ended(progress.error ? "failed" : progress.stopped ? "cancelled" : "completed", progress.copied);
    }
  }

  return async (owner: number, request: T3Request, chooseFile?: (save: boolean) => Promise<string | undefined>): Promise<T3Result> => {
    if (request.action === "detect") {
      return { kind: "detected", found: await fs.stat(t3Directory()).then(s => s.isDirectory(), () => false) };
    }
    if (request.action === "preview") {
      if (scanning || (current?.progress && !current.progress.done)) return { kind: "running" };
      scanning = true;
      try {
        const plan = await services.read({ mode: "preview", knownRoots: services.knownRoots() });
        if (!("projects" in plan)) throw new Error("Invalid preview");
        // Our own sentences and counts: no folder, project or chat in them.
        if (plan.warnings.length) services.warn("t3_import.preview_warnings", { warnings: plan.warnings });
        // T3 Code moved on. The person only sees that chats can't be copied.
        if (plan.unknownFormat) captureProblem("T3 Code chat format not known", { fingerprint: ["t3_import", "unknown_format"], tags: { area: "t3_import" } });
        const token = randomUUID();
        const lifetime = 15 * 60_000;
        current = { plan, token, owner, expires: Date.now() + lifetime };
        setTimeout(() => {
          if (current?.token === token && !current.progress) current = undefined;
        }, lifetime).unref();
        return { kind: "review", review: {
          token, preferences: compatible(plan.preferences), warnings: plan.warnings,
          projects: plan.projects.map(({ root, active, settled, snoozed, existing }) => ({ root, active, settled, snoozed, existing })),
        } };
      } finally { scanning = false; }
    }
    if (!current || current.owner !== owner || current.token !== request.token) throw reviewAgain();
    if (request.action === "savePreferences" || request.action === "pickPreferences") {
      const reviewed = current;
      if (reviewed.progress || Date.now() > reviewed.expires || !chooseFile) throw reviewAgain();
      const file = await chooseFile(request.action === "savePreferences");
      if (!file) return { kind: "file" };
      if (reviewed !== current || reviewed.progress || Date.now() > reviewed.expires) throw reviewAgain();
      if (request.action === "savePreferences") {
        const { fontSize, searchEngine, favorites } = compatible(reviewed.plan.preferences);
        const content = {
          format: "t3-preferences-v1", fontSizeTerminal: fontSize, browserSearchEngine: searchEngine,
          favorites: favorites?.map(({ provider, model }) => ({ provider: provider === "codex" ? "codex" : "claudeAgent", model })),
        };
        try {
          await fs.writeFile(file, JSON.stringify(content, null, 2), { flag: "wx", mode: 0o600 });
        } catch (error) {
          // A name already taken, or a folder this person can't write in.
          throw markExpected(error as Error, "user");
        }
        return { kind: "file", saved: true };
      }
      const stat = await fs.lstat(file);
      const content = stat.isFile() && stat.size <= 64 * 1024 ? await fs.readFile(file, "utf8").then(text => JSON.parse(text)).catch(() => null) : null;
      if (content?.format !== "t3-preferences-v1") throw new AdeExpectedError("Not a saved preferences file.", "user");
      return { kind: "file", preferences: compatible(readT3Preferences(content)) };
    }
    if (request.action === "start" && !current.progress) {
      if (scanning || Date.now() > current.expires || !Array.isArray(request.projects)) throw reviewAgain();
      // A checkbox for a project never authorizes reading its messages.
      // Resolve both choices against the exact roots shown in this review.
      const choices = new Map<string, boolean>();
      for (const project of request.projects) {
        if (typeof project?.root !== "string" || typeof project.copyChats !== "boolean" || choices.has(project.root)) {
          throw new Error("Invalid project selection.");
        }
        choices.set(project.root, project.copyChats);
      }
      const projects = current.plan.projects.filter(project => choices.has(project.root));
      if (projects.length !== choices.size) throw new Error("Unexpected project.");
      const withChats = projects.filter(project => choices.get(project.root));
      current.progress = {
        roots: [], total: withChats.reduce((sum, project) => sum + project.tickets.length, 0),
        copied: 0, existing: 0, skipped: 0, done: false, stopped: false,
      };
      void apply(current.plan, current.progress, projects.map(p => p.root), new Set(withChats.map(p => p.root)));
    }
    if (!current.progress) throw reviewAgain();
    if (request.action === "stop" && !current.progress.done) current.progress.stopped = true;
    return { kind: "progress", progress: { ...current.progress } };
  };
}

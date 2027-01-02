import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LaneEnvInitConfig, LaneTemplate } from "../../../shared/types";
import { createLaneEnvironmentService } from "../lanes/laneEnvironmentService";
import { createLaneTemplateService } from "../lanes/laneTemplateService";
import { createWorkspaceSetupService, expectedDependencyRoots } from "./workspaceSetup";

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;
const roots: string[] = [];
const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const nodeScript = (script: string): string[] => [process.execPath, "-e", script];

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-workspace-setup-")));
  roots.push(root);
  const projectRoot = path.join(root, "project");
  const adeDir = path.join(projectRoot, ".ade");
  const copyPath = path.join(root, "copy");
  fs.mkdirSync(adeDir, { recursive: true });
  fs.mkdirSync(copyPath, { recursive: true });
  const events: unknown[] = [];
  const laneEnvironmentService = createLaneEnvironmentService({
    projectRoot,
    adeDir,
    logger,
    broadcastEvent: (event) => events.push(event),
  });
  disposers.push(() => laneEnvironmentService.dispose());

  const templates = new Map<string, LaneTemplate>();
  let defaultTemplateId: string | null = null;
  const newLaneSettings = {
    getTemplates: () => [...templates.values()],
    getDefaults: () => ({ templateId: defaultTemplateId }),
    setTemplates: (next: LaneTemplate[]) => {
      templates.clear();
      for (const template of next) templates.set(template.id, template);
    },
    setDefaults: (next: { templateId?: string | null }) => {
      defaultTemplateId = next.templateId ?? null;
    },
  } as never;
  const laneTemplateService = createLaneTemplateService({ logger, newLaneSettings });
  let effective: { laneEnvInit?: LaneEnvInitConfig; laneOverlayPolicies?: [] } = {};
  const service = createWorkspaceSetupService({
    projectRoot,
    adeDir,
    logger,
    laneEnvironmentService,
    laneTemplateService,
    projectConfigService: { getEffective: () => effective },
    toolchainFingerprint: (commands) => `test-toolchain:${commands.join(",")}`,
    systemFingerprint: () => "test-system",
  });
  disposers.push(() => service.dispose());
  return {
    root,
    projectRoot,
    adeDir,
    copyPath,
    laneEnvironmentService,
    laneTemplateService,
    service,
    setEffective: (next: typeof effective) => { effective = next; },
  };
}

describe("workspaceSetup trusted lane template pipeline", () => {
  it("runs once per input fingerprint, coalesces concurrent callers and reuses only a matching completed run", async () => {
    const f = fixture();
    const laneId = "remote-work-abc123";
    fs.writeFileSync(path.join(f.copyPath, "package-lock.json"), '{"lockfileVersion":3,"v":1}\n');
    f.laneTemplateService.saveTemplate({
      id: "web",
      name: "Web",
      dependencies: [{
        command: nodeScript(
          "const fs=require('fs');fs.appendFileSync('runs.txt','run\\n');"
          + "if(!fs.existsSync('go')){fs.writeFileSync('started','');const end=Date.now()+10000;while(!fs.existsSync('go')&&Date.now()<end){}}",
        ),
      }],
    });
    const request = { copyPath: f.copyPath, laneId, setupKey: "web", branchRef: "feature/x", name: "Web copy" };

    const first = f.service.ensureSetup(request);
    await vi.waitFor(() => expect(fs.existsSync(path.join(f.copyPath, "started"))).toBe(true), { timeout: 10_000 });
    const second = f.service.ensureSetup(request);
    fs.writeFileSync(path.join(f.copyPath, "go"), "");

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.state).toBe("completed");
    expect(secondResult.state).toBe("completed");
    expect(firstResult.reused).toBe(false);
    expect(firstResult.templateId).toBe("web");
    expect(firstResult.templateName).toBe("Web");
    expect(firstResult.progress.steps.map((step) => `${step.kind}:${step.status}`)).toEqual(["dependencies:completed"]);
    const runsFile = path.join(f.copyPath, "runs.txt");
    expect(fs.readFileSync(runsFile, "utf8").trim().split("\n")).toHaveLength(1);

    const reused = await f.service.ensureSetup(request);
    expect(reused.reused).toBe(true);
    expect(reused.state).toBe("completed");
    expect(reused.fingerprint).toBe(firstResult.fingerprint);
    expect(fs.readFileSync(runsFile, "utf8").trim().split("\n")).toHaveLength(1);
    expect(f.service.getStatus({ laneId, copyPath: f.copyPath }).record?.status).toBe("completed");

    // A manifest input change is a new fingerprint: setup runs again.
    fs.writeFileSync(path.join(f.copyPath, "package-lock.json"), '{"lockfileVersion":3,"v":2}\n');
    const changed = await f.service.ensureSetup(request);
    expect(changed.reused).toBe(false);
    expect(changed.fingerprint).not.toBe(firstResult.fingerprint);
    expect(fs.readFileSync(runsFile, "utf8").trim().split("\n")).toHaveLength(2);

    // A copy deleted and recreated at the same path is a new workspace, not the completed one.
    fs.rmSync(f.copyPath, { recursive: true, force: true });
    fs.mkdirSync(f.copyPath, { recursive: true });
    fs.writeFileSync(path.join(f.copyPath, "package-lock.json"), '{"lockfileVersion":3,"v":2}\n');
    fs.writeFileSync(path.join(f.copyPath, "go"), "");
    const recreated = await f.service.ensureSetup(request);
    expect(recreated.reused).toBe(false);
    expect(recreated.state).toBe("completed");
    expect(fs.readFileSync(path.join(f.copyPath, "runs.txt"), "utf8").trim().split("\n")).toHaveLength(1);

    // The template is trusted configuration: an unknown setup key fails closed.
    await expect(f.service.ensureSetup({ ...request, setupKey: "missing" })).rejects.toThrow("Template not found: missing");
  });

  it("retries a failed setup instead of reusing its record, then exposes completed status", async () => {
    const f = fixture();
    const laneId = "remote-work-retry";
    f.laneTemplateService.saveTemplate({
      id: "flaky",
      name: "Flaky",
      dependencies: [{
        command: nodeScript(
          "const fs=require('fs');if(!fs.existsSync('attempt')){fs.writeFileSync('attempt','1');process.exit(3);}fs.writeFileSync('ok','yes');",
        ),
      }],
    });
    const request = { copyPath: f.copyPath, laneId, setupKey: "flaky" };

    const failed = await f.service.ensureSetup(request);
    expect(failed.state).toBe("failed");
    expect(failed.error).toContain("exited with code 3");
    expect(fs.existsSync(path.join(f.copyPath, "ok"))).toBe(false);
    expect(f.service.getStatus({ laneId, copyPath: f.copyPath }).record?.status).toBe("failed");

    const retried = await f.service.ensureSetup(request);
    expect(retried.reused).toBe(false);
    expect(retried.state).toBe("completed");
    expect(retried.error).toBeNull();
    expect(fs.readFileSync(path.join(f.copyPath, "ok"), "utf8")).toBe("yes");

    const reused = await f.service.ensureSetup(request);
    expect(reused.reused).toBe(true);
    expect(f.service.getStatus({ laneId, copyPath: f.copyPath }).progress?.overallStatus).toBe("completed");
  });

  it("verifies declared dependency folders still exist before reusing a completed setup", async () => {
    const f = fixture();
    const laneId = "remote-work-deps";
    const seed = path.join(f.projectRoot, "seed", "node_modules", "pkg");
    fs.mkdirSync(seed, { recursive: true });
    fs.writeFileSync(path.join(seed, "index.js"), "module.exports = 1;\n");
    const template: LaneTemplate = {
      id: "copier",
      name: "Copier",
      copyPaths: [{ source: "seed/node_modules", dest: "node_modules" }],
    };
    f.laneTemplateService.saveTemplate(template);
    f.setEffective({ laneEnvInit: { copyPaths: template.copyPaths } });
    const config: LaneEnvInitConfig = { copyPaths: template.copyPaths };
    expect(expectedDependencyRoots(config)).toEqual(["node_modules"]);

    const first = await f.service.ensureSetup({ copyPath: f.copyPath, laneId, setupKey: "copier" });
    expect(first.state).toBe("completed");
    expect(first.dependencyRoots).toEqual(["node_modules"]);
    expect(fs.existsSync(path.join(f.copyPath, "node_modules", "pkg", "index.js"))).toBe(true);

    // Deleting the dependency tree invalidates reuse even though the input fingerprint still matches.
    fs.rmSync(path.join(f.copyPath, "node_modules"), { recursive: true, force: true });
    const second = await f.service.ensureSetup({ copyPath: f.copyPath, laneId, setupKey: "copier" });
    expect(second.reused).toBe(false);
    expect(second.state).toBe("completed");
    expect(fs.existsSync(path.join(f.copyPath, "node_modules", "pkg", "index.js"))).toBe(true);

    // A root install can also own non-hoisted workspace packages.
    const nested = path.join(f.copyPath, "apps/web/node_modules");
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, "dep"), "1");
    fs.writeFileSync(path.join(f.copyPath, "package.json"), '{"workspaces":["apps/*"]}');
    fs.writeFileSync(path.join(f.copyPath, "apps/web/package.json"), '{"name":"web"}');
    const setup = () => f.service.ensureSetup({ copyPath: f.copyPath, laneId, setupKey: "copier" });
    expect((await setup()).dependencyRoots).toContain("apps/web/node_modules");
    expect((await setup()).reused).toBe(true);
    fs.writeFileSync(path.join(f.copyPath, "apps/web/package-lock.json"), "{}");
    expect((await setup()).reused).toBe(false);
    fs.rmSync(nested, { recursive: true });
    expect((await setup()).reused).toBe(false);

    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, "stale"), "1");
    expect((await setup()).reused).toBe(false);
    fs.writeFileSync(path.join(f.copyPath, "package.json"), '{"workspaces":["apps/**"]}');
    await setup();
    expect((await setup()).reused).toBe(false);

    // A forced rerun ignores the completed record.
    const forced = await f.service.ensureSetup({ copyPath: f.copyPath, laneId, setupKey: "copier" }, { force: true });
    expect(forced.reused).toBe(false);
    expect(forced.state).toBe("completed");
  });

  it.skipIf(process.platform === "win32")("detaches at the blocking boundary and joins the same background run on a later await", async () => {
    const f = fixture();
    const laneId = "remote-work-bg";
    const script = "const fs=require('fs');const end=Date.now()+10000;while(!fs.existsSync('bg-go')&&Date.now()<end){}fs.writeFileSync('bg-done','done');";
    const quoted = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
    f.laneTemplateService.saveTemplate({
      id: "bg",
      name: "Background",
      setupScript: {
        steps: [{ id: "bg", label: "Background step", commands: [`${quoted(process.execPath)} -e ${JSON.stringify(script)}`], phase: "background" }],
      },
    });
    const request = { copyPath: f.copyPath, laneId, setupKey: "bg" };
    const early = await f.service.ensureSetup(request, { background: "detach" });
    expect(early.state).toBe("running");
    expect(early.progress.backgroundStatus).toBe("running");
    expect(early.progress.blockingDoneAt).toBeTruthy();
    expect(fs.existsSync(path.join(f.copyPath, "bg-done"))).toBe(false);
    expect(f.service.getStatus({ laneId, copyPath: f.copyPath }).progress?.overallStatus).toBe("running");

    fs.writeFileSync(path.join(f.copyPath, "bg-go"), "");
    const joined = await f.service.ensureSetup(request, { background: "await" });
    expect(joined.state).toBe("completed");
    expect(joined.progress.backgroundStatus).toBe("completed");
    expect(fs.existsSync(path.join(f.copyPath, "bg-done"))).toBe(true);
  });
});

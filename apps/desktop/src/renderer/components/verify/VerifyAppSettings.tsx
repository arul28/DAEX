import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Check, CircleNotch, Cube, Key, MagicWand, Minus, Play, X } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { OpenProjectBinding, ProjectSecretSummary } from "../../../shared/types";
import { VERIFY_LIMITS, type VerifyBootRecipe, type VerifyBootTest, type VerifyBootTier, type VerifyEnvironmentConfig, type VerifySnapshotRefreshPolicy } from "../../../shared/verify/verifyTypes";
import { ipcErrorMessage } from "../../lib/format";
import { readVerifyHome, verifyConfigNow } from "../../state/verifyHomeStore";
import { ModernRow, ModernRows, SettingsSelect } from "../settings/primitives";
import { CheckMark } from "../settings/providers/computers/AccountComputersMenu";
import "../settings/providers/computers/computerSignIns.css";
import { settingsRouteFor } from "../settings/settingsManifest";
import { Group, ListField, useDraft, type VerifySettingsProps } from "./VerifyRepoConfig";
import { CodeWords } from "./VerifyFindingCard";
import { VerifyPill, useMounted, useNow } from "./verifyParts";
import { ProofModeChoices } from "./verifyPickers";
import { hasBootableAppRecipe, proofModeConfigChange, readVerifyProofMode } from "./verifyProofMode";
import { NOT_REACHED, snapshotWords } from "./verifyWords";

const POLICIES: Array<{ value: VerifySnapshotRefreshPolicy; label: string }> = [
  { value: "piggyback_on_drift", label: "When it falls behind (Recommended)" },
  { value: "weekly", label: "Once a week" },
  { value: "manual", label: "Manual only" },
];

const TIERS: Record<VerifyBootTier["tier"], { name: string; hint: string }> = {
  port: { name: "App starts", hint: "The app listens on its port" },
  content: { name: "Page loads", hint: "The initial route renders content" },
  health: { name: "Ready check passes", hint: "The ready URL answers successfully" },
  smoke: { name: "Smoke checks pass", hint: "Your custom check commands pass" },
};
const TIER_IDS = Object.keys(TIERS) as Array<VerifyBootTier["tier"]>;
const EMPTY_RECIPE: VerifyBootRecipe = { install: [], start: null, smoke: [], port: null };
/** Null for no text, undefined for text that is not a valid port. */
const portOf = (text: string): number | null | undefined => {
  const value = Number(text);
  return !text.trim() ? null : Number.isInteger(value) && value > 0 && value < 65_536 ? value : undefined;
};

export function VerifyAppSettings(props: VerifySettingsProps) {
  const { summary, config, save } = props;
  const app = config.environmentConfig;
  const proofMode = readVerifyProofMode(config, summary.repo);
  const set = (environmentConfig: Partial<VerifyEnvironmentConfig>) => save({ environmentConfig });

  return (
    <>
      <Group
        title="Visual proof mode"
        hint="Control whether reviews boot your app to capture live screenshots and video proof."
      >
        <ProofModeChoices value={proofMode} onChange={(next) => void save(proofModeConfigChange(next, app))} />
        {proofMode === "always" && !hasBootableAppRecipe(app.bootRecipe) ? (
          <p className="vf-note">Add and verify a start command and port below so reviews can boot your app for visual proof.</p>
        ) : null}
      </Group>

      {proofMode === "code_only" ? (
        <div className="kit-panel vf-rules-none">
          <Cube size={18} weight="duotone" aria-hidden />
          <span>App snapshot booting is paused in Code only mode. Switch to <b>Auto</b> or <b>Always attach visual proof</b> above to configure a live snapshot.</span>
        </div>
      ) : (
        <AppGroup {...props} set={set} />
      )}

      <SecretsGroup pin={props.pin} picked={app.verifySecretNames} onChange={(verifySecretNames) => void set({ verifySecretNames })} />
    </>
  );
}

function AppGroup({ summary, config, pin, set }: VerifySettingsProps & { set: (change: Partial<VerifyEnvironmentConfig>) => Promise<boolean> }) {
  const mounted = useMounted();
  const now = useNow(false);
  const app = config.environmentConfig;
  const recipe = app.bootRecipe ?? EMPTY_RECIPE;
  const setRecipe = (change: Partial<VerifyBootRecipe>) => {
    const current = verifyConfigNow(summary.repo) ?? config;
    const next = { ...current.environmentConfig.bootRecipe ?? EMPTY_RECIPE, ...change };
    const cleaned = next.install.length || next.start || next.smoke.length || next.port ? next : null;
    const proofMode = readVerifyProofMode(current, summary.repo);
    return set({
      bootRecipe: cleaned,
      mode: proofMode !== "code_only" && hasBootableAppRecipe(cleaned) ? "code_and_ui" : "code_only",
    });
  };
  const [busy, setBusy] = useState<"detect" | "test" | null>(null);
  const [found, setFound] = useState<string[] | null>(null);
  const [test, setTest] = useState<VerifyBootTest | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const run = async (what: "detect" | "test", work: (at: OpenProjectBinding) => Promise<void>) => {
    if (!pin || busy) return;
    setBusy(what);
    setProblem(null);
    try {
      await work(pin);
    } catch (error) {
      if (mounted.current) setProblem(ipcErrorMessage(error));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  const detect = () => run("detect", async (at) => {
    const { evidence, mode: _mode, ...proposal } = await window.ade.verify.detectEnvironment(at);
    if (mounted.current) setFound(evidence);
    if (!proposal.bootRecipe) return;
    // Save even if the user switched tabs while Auto-detect ran; useVerifySettings owns the unmount-safe save queue.
    const current = verifyConfigNow(summary.repo) ?? config;
    const notesNow = current.environmentConfig.verifyMd;
    const proofMode = readVerifyProofMode(current, summary.repo);
    await set({
      bootRecipe: proposal.bootRecipe,
      readyCheckUrl: proposal.readyCheckUrl,
      mode: proofMode !== "code_only" && hasBootableAppRecipe(proposal.bootRecipe) ? "code_and_ui" : "code_only",
      ...(notesNow?.trim() ? {} : { verifyMd: proposal.verifyMd }),
    });
  });
  const boot = () => run("test", async (at) => {
    setTest(null);
    // Read latest config from store in case a field blurred right before clicking Build & verify.
    const liveEnv = verifyConfigNow(summary.repo)?.environmentConfig ?? app;
    const result = await window.ade.verify.testBoot({
      bootRecipe: liveEnv.bootRecipe,
      readyCheckUrl: liveEnv.readyCheckUrl,
      verifySecretNames: liveEnv.verifySecretNames,
    }, at);
    if (!mounted.current) return;
    setTest(result);
    await readVerifyHome({ available: false });
  });
  const notes = useDraft(app.verifyMd ?? "", (text) => set({ verifyMd: text.trim() ? text : null }));
  const start = useDraft(recipe.start ?? "", (text) => setRecipe({ start: text.trim() || null }));
  const ready = useDraft(app.readyCheckUrl ?? "", (text) => set({ readyCheckUrl: text.trim() || null }));
  const port = useDraft(recipe.port ? String(recipe.port) : "", (text) => {
    const value = portOf(text);
    return value === undefined ? Promise.resolve(false) : setRecipe({ port: value });
  });
  const badPort = portOf(port.value) === undefined;
  const health = snapshotWords(summary.snapshot, now);
  const offline = pin ? undefined : NOT_REACHED;

  return (
    <>
      <Group
        title="Environment snapshot setup"
        hint="Click Auto-detect to fill in your start recipe, then Build & verify snapshot."
        aside={(
          <div className="vf-group-actions">
            <button type="button" className="kit-btn" disabled={!pin || busy !== null} title={offline} onClick={() => void detect()}>
              {busy === "detect" ? <CircleNotch size={13} className="animate-spin" aria-hidden /> : <MagicWand size={13} aria-hidden />}Auto-detect
            </button>
            <button type="button" className="kit-btn kit-btn-primary" disabled={!pin || busy !== null} title={offline} onClick={() => void boot()}>
              {busy === "test" ? <CircleNotch size={13} className="animate-spin" aria-hidden /> : <Play size={12} weight="fill" aria-hidden />}
              {busy === "test" ? "Building…" : "Build & verify"}
            </button>
          </div>
        )}
      >
        {problem ? <p className="vf-note" data-tone="crit" role="alert">{problem}</p> : null}
        {found ? <ul className="vf-found" aria-label="Detected setup">{found.length ? found.map((line) => <li key={line}><Check size={12} weight="bold" aria-hidden /><span><CodeWords text={line} /></span></li>) : <li>Couldn&apos;t detect how your app starts. Enter the commands below.</li>}</ul> : null}
        {busy === "test" || test ? <BootResult test={test} /> : null}
        <div className="vf-fields">
          <ListField id="vf-install" label="Install commands" lines placeholder="npm ci" value={recipe.install} onSave={(install) => setRecipe({ install })} />
          <ListField id="vf-smoke" label="Smoke check commands (optional)" lines placeholder="npm run smoke" value={recipe.smoke} onSave={(smoke) => setRecipe({ smoke })} />
          <div className="vf-field"><label htmlFor="vf-start">Start command</label><input id="vf-start" className="kit-input vf-mono" value={start.value} placeholder="npm run dev" spellCheck={false} autoComplete="off" onChange={(event) => start.onChange(event.target.value)} onBlur={start.onBlur} /></div>
          <div className="vf-field-pair">
            <div className="vf-field"><label htmlFor="vf-port">Port</label><input id="vf-port" className="kit-input vf-mono" inputMode="numeric" value={port.value} placeholder="5173" autoComplete="off" aria-invalid={badPort || undefined} onChange={(event) => port.onChange(event.target.value)} onBlur={port.onBlur} />{badPort ? <small className="vf-crit" role="alert">1 to 65535</small> : null}</div>
            <div className="vf-field"><label htmlFor="vf-ready">Ready URL (optional)</label><input id="vf-ready" className="kit-input vf-mono" value={ready.value} placeholder="http://localhost:5173/" spellCheck={false} autoComplete="off" onChange={(event) => ready.onChange(event.target.value)} onBlur={ready.onBlur} /></div>
          </div>
          <div className="vf-field" data-wide><label htmlFor="vf-notes">App testing notes (VERIFY.md)</label><textarea id="vf-notes" className="kit-input vf-area" rows={5} maxLength={VERIFY_LIMITS.verifyMd} value={notes.value} placeholder="Sign in as demo@example.com. The dashboard is at /overview." onChange={(event) => notes.onChange(event.target.value)} onBlur={notes.onBlur} /></div>
        </div>
      </Group>

      <Group title="Snapshot status" hint={`Checks that your install and start recipe boots cleanly for live UI proof (saved as a reusable snapshot on ${BRAND.CLOUD_NAME}).`}>
        <ModernRows>
          <ModernRow title={<span className="vf-health">Status<VerifyPill tone={health.tone}>{health.label}</VerifyPill></span>} hint={summary.snapshot.health === "none" ? "Click Build & verify above to test your start recipe." : undefined}>
            {summary.snapshot.detail ? <pre className="vf-detail-text" tabIndex={0}>{summary.snapshot.detail}</pre> : null}
          </ModernRow>
          <ModernRow title="Refresh schedule" hint={`Applies to ${BRAND.CLOUD_NAME} snapshots. Your own computers always use the latest checkout.`} control={<SettingsSelect ariaLabel="Refresh schedule" value={app.snapshotRefreshPolicy} options={POLICIES} onChange={(snapshotRefreshPolicy) => void set({ snapshotRefreshPolicy })} />} />
        </ModernRows>
      </Group>
    </>
  );
}

/** The four checks of a snapshot boot, in order. */
function BootResult({ test }: { test: VerifyBootTest | null }) {
  const byId = new Map(test?.tiers.map((tier) => [tier.tier, tier]) ?? []);
  return (
    <div className="kit-panel vf-boot" role="status" aria-label="Snapshot verification">
      <ol>
        {TIER_IDS.map((id) => {
          const tier = byId.get(id);
          const status = !test ? "running" : tier?.status ?? "skipped";
          return (
            <li key={id} data-status={status}>
              <i>{status === "running" ? <CircleNotch size={12} className="animate-spin" aria-label="Testing" /> : status === "passed" ? <Check size={11} weight="bold" aria-label="Passed" /> : status === "failed" ? <X size={11} weight="bold" aria-label="Failed" /> : <Minus size={11} weight="bold" aria-label="Not tested" />}</i>
              <b>{TIERS[id].name}</b><span>{tier?.detail ?? (test && status === "skipped" ? (id === "smoke" ? "No smoke commands configured" : "Not tested") : TIERS[id].hint)}</span>
            </li>
          );
        })}
      </ol>
      {test ? <p data-ok={test.ok || undefined}><b>{!test.ok ? "Your app didn't start." : byId.get("port")?.status === "passed" ? "Environment verified — your app starts cleanly." : "Installed. Add a start command and port to capture UI proof."}</b></p> : <p>Installing dependencies and starting your main branch. This can take a few minutes.</p>}
      {test?.detail ? <pre className="vf-detail-text" tabIndex={0}>{test.detail}</pre> : null}
    </div>
  );
}

/** The names of the project's secrets on its computer. No value is ever read here. */
function SecretsGroup({ pin, picked, onChange }: { pin: OpenProjectBinding | null; picked: readonly string[]; onChange: (names: string[]) => void }) {
  const key = pin?.key ?? null;
  const [read, setRead] = useState<{ key: string | null; secrets: ProjectSecretSummary[]; failed: boolean }>({ key: null, secrets: [], failed: false });
  useEffect(() => {
    if (!pin) return undefined;
    let open = true;
    window.ade.projectSecrets.list(pin).then(
      (answer) => { if (open) setRead({ key: pin.key, secrets: answer.secrets, failed: false }); },
      () => { if (open) setRead({ key: pin.key, secrets: [], failed: true }); },
    );
    return () => { open = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the computer, not the object that names it.
  }, [key]);
  const known = key !== null && read.key === key;
  const names = [...new Set([...picked, ...(known ? read.secrets.map((secret) => secret.name) : [])])].sort();
  const has = new Set(read.secrets.map((secret) => secret.name));
  return (
    <Group title="Secrets" hint="Passed to your app when it boots. Never baked into snapshots, never exposed to forks." aside={<Link className="kit-btn" data-size="sm" to={settingsRouteFor("passwords.secrets")}><Key size={12} aria-hidden />Manage secrets</Link>}>
      {names.length ? (
        <div className="kit-panel vf-secrets" role="group" aria-label="Secrets for your app">
          {names.map((name) => {
            const on = picked.includes(name);
            return (
              <div key={name} className="ade-acm-row">
                <button type="button" role="checkbox" aria-checked={on} className="ade-acm-pick" onClick={() => onChange(on ? picked.filter((entry) => entry !== name) : [...picked, name])}>
                  <CheckMark on={on} />
                  <span className="ade-acm-text"><span className="ade-acm-name vf-mono">{name}</span>{known && !read.failed && !has.has(name) ? <span className="ade-acm-status">Not on this computer</span> : null}</span>
                </button>
              </div>
            );
          })}
        </div>
      ) : <div className="kit-panel vf-rules-none"><Key size={20} weight="duotone" aria-hidden /><span>{!pin ? `${NOT_REACHED}, so its secrets can't be listed.` : !known ? "Loading…" : read.failed ? "Its computer didn't list its secrets." : "This project has no secrets."}</span></div>}
    </Group>
  );
}

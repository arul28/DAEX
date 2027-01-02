import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Check, CircleNotch, Code, Key, MagicWand, Minus, Play, X, AppWindow } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { OpenProjectBinding, ProjectSecretSummary } from "../../../shared/types";
import { VERIFY_LIMITS, type VerifyBootRecipe, type VerifyBootTest, type VerifyBootTier, type VerifyEnvironmentConfig, type VerifyEnvironmentMode, type VerifySnapshotRefreshPolicy } from "../../../shared/verify/verifyTypes";
import { ipcErrorMessage } from "../../lib/format";
import { readVerifyHome, verifyConfigNow } from "../../state/verifyHomeStore";
import { ModernRow, ModernRows, SettingsSelect } from "../settings/primitives";
import { CheckMark } from "../settings/providers/computers/AccountComputersMenu";
import "../settings/providers/computers/computerSignIns.css";
import { settingsRouteFor } from "../settings/settingsManifest";
import { Group, ListField, useDraft, type VerifySettingsProps } from "./VerifyRepoConfig";
import { CodeWords } from "./VerifyFindingCard";
import { VerifyPill, onRadioKeys } from "./verifyParts";
import { snapshotWords } from "./verifyWords";

const MODES: Array<{ id: VerifyEnvironmentMode; title: string; text: string; icon: typeof Code }> = [
  { id: "code_only", title: "Code", text: "Reads the change and runs small scripts. Ready now.", icon: Code },
  { id: "code_and_ui", title: "Code + UI", text: "Also starts your app and uses it, with screenshots.", icon: AppWindow },
];
const POLICIES: Array<{ value: VerifySnapshotRefreshPolicy; label: string }> = [
  { value: "piggyback_on_drift", label: "When it falls behind (Recommended)" }, { value: "weekly", label: "Once a week" }, { value: "manual", label: "Only by hand" },
];
const TIERS: Record<VerifyBootTier["tier"], { name: string; hint: string }> = {
  port: { name: "It starts", hint: "The app listens on its port" },
  content: { name: "It shows a page", hint: "The first page has content" },
  health: { name: "It says it is ready", hint: "The ready address answers" },
  smoke: { name: "It works", hint: "Your own check commands pass" },
};
const TIER_IDS = Object.keys(TIERS) as Array<VerifyBootTier["tier"]>;
const EMPTY_RECIPE: VerifyBootRecipe = { install: [], start: null, smoke: [], port: null };
/** Null for no text, undefined for text that is no port. */
const portOf = (text: string): number | null | undefined => {
  const value = Number(text);
  return !text.trim() ? null : Number.isInteger(value) && value > 0 && value < 65_536 ? value : undefined;
};

export function VerifyAppSettings(props: VerifySettingsProps) {
  const { config, save } = props;
  const app = config.environmentConfig;
  const set = (environmentConfig: Partial<VerifyEnvironmentConfig>) => save({ environmentConfig });
  const withApp = app.mode === "code_and_ui";
  return (
    <>
      <Group title="What to test">
        <div className="vf-choices" data-count="2" role="radiogroup" aria-label="What to test" onKeyDown={onRadioKeys}>
          {MODES.map(({ id, title, text, icon: Glyph }) => (
            <button key={id} type="button" role="radio" aria-checked={app.mode === id} tabIndex={app.mode === id ? 0 : -1} onClick={() => { if (app.mode !== id) void set({ mode: id }); }}>
              <Glyph size={18} weight={app.mode === id ? "fill" : "regular"} aria-hidden /><b>{title}</b><span>{text}</span>
            </button>
          ))}
        </div>
      </Group>
      {withApp ? <AppGroup {...props} set={set} /> : null}
      <SecretsGroup pin={props.pin} picked={app.verifySecretNames} onChange={(verifySecretNames) => void set({ verifySecretNames })} />
    </>
  );
}

function AppGroup({ summary, config, pin, set }: VerifySettingsProps & { set: (change: Partial<VerifyEnvironmentConfig>) => Promise<boolean> }) {
  const app = config.environmentConfig;
  const recipe = app.bootRecipe ?? EMPTY_RECIPE;
  const setRecipe = (change: Partial<VerifyBootRecipe>) => {
    // Two fields can be saved in one go, as the page closes: each adds to what the other just changed.
    const next = { ...(verifyConfigNow(summary.repo) ?? config).environmentConfig.bootRecipe ?? EMPTY_RECIPE, ...change };
    return set({ bootRecipe: next.install.length || next.start || next.smoke.length || next.port ? next : null });
  };
  const [busy, setBusy] = useState<"detect" | "test" | null>(null);
  const [found, setFound] = useState<string[] | null>(null);
  const [test, setTest] = useState<VerifyBootTest | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const run = async (what: "detect" | "test", work: (at: OpenProjectBinding) => Promise<void>) => {
    if (!pin || busy) return;
    setBusy(what);
    setProblem(null);
    try { await work(pin); } catch (error) { setProblem(ipcErrorMessage(error)); } finally { setBusy(null); }
  };
  const detect = () => run("detect", async (at) => {
    const { evidence, mode: _mode, ...proposal } = await window.ade.verify.detectEnvironment(at);
    setFound(evidence);
    if (!proposal.bootRecipe) return;
    // The person's own notes are never written over.
    const notesNow = verifyConfigNow(summary.repo)?.environmentConfig.verifyMd;
    await set({ bootRecipe: proposal.bootRecipe, readyCheckUrl: proposal.readyCheckUrl, ...(notesNow?.trim() ? {} : { verifyMd: proposal.verifyMd }) });
  });
  const boot = () => run("test", async (at) => {
    setTest(null);
    setTest(await window.ade.verify.testBoot({ bootRecipe: app.bootRecipe, readyCheckUrl: app.readyCheckUrl, verifySecretNames: app.verifySecretNames }, at));
    await readVerifyHome({ available: false });
  });
  const notes = useDraft(app.verifyMd ?? "", (text) => set({ verifyMd: text.trim() ? text : null }));
  const start = useDraft(recipe.start ?? "", (text) => setRecipe({ start: text.trim() || null }));
  const ready = useDraft(app.readyCheckUrl ?? "", (text) => set({ readyCheckUrl: text.trim() || null }));
  const port = useDraft(recipe.port ? String(recipe.port) : "", (text) => {
    const value = portOf(text);
    // What is no port stays in the field, and the saved one stays saved.
    return value === undefined ? Promise.resolve(false) : setRecipe({ port: value });
  });
  const badPort = portOf(port.value) === undefined;
  const health = snapshotWords(summary.snapshot, Date.now());
  const offline = pin ? undefined : "Its computer is offline";
  return (
    <>
      <Group
        title="Start your app"
        hint="Press Auto-detect, then Test boot."
        aside={(
          <div className="vf-group-actions">
            <button type="button" className="kit-btn" disabled={!pin || busy !== null} title={offline} onClick={() => void detect()}>{busy === "detect" ? <CircleNotch size={13} className="animate-spin" aria-hidden /> : <MagicWand size={13} aria-hidden />}Auto-detect</button>
            <button type="button" className="kit-btn kit-btn-primary" disabled={!pin || busy !== null} title={offline} onClick={() => void boot()}>{busy === "test" ? <CircleNotch size={13} className="animate-spin" aria-hidden /> : <Play size={12} weight="fill" aria-hidden />}{busy === "test" ? "Testing…" : "Test boot"}</button>
          </div>
        )}
      >
        {problem ? <p className="vf-note" data-tone="crit" role="alert">{problem}</p> : null}
        {found ? <ul className="vf-found" aria-label="What was found">{found.length ? found.map((line) => <li key={line}><Check size={12} weight="bold" aria-hidden /><span><CodeWords text={line} /></span></li>) : <li>Nothing here says how the app starts. Fill it in below.</li>}</ul> : null}
        {busy === "test" || test ? <BootResult test={test} /> : null}
        <div className="vf-fields">
          <ListField id="vf-install" label="Install" lines placeholder="npm ci" value={recipe.install} onSave={(install) => setRecipe({ install })} />
          <ListField id="vf-smoke" label="Check commands (optional)" lines placeholder="npm run smoke" value={recipe.smoke} onSave={(smoke) => setRecipe({ smoke })} />
          <div className="vf-field"><label htmlFor="vf-start">Start</label><input id="vf-start" className="kit-input vf-mono" value={start.value} placeholder="npm run dev" spellCheck={false} autoComplete="off" onChange={(event) => start.onChange(event.target.value)} onBlur={start.onBlur} /></div>
          <div className="vf-field-pair">
            <div className="vf-field"><label htmlFor="vf-port">Port</label><input id="vf-port" className="kit-input vf-mono" inputMode="numeric" value={port.value} placeholder="5173" autoComplete="off" aria-invalid={badPort || undefined} onChange={(event) => port.onChange(event.target.value)} onBlur={port.onBlur} />{badPort ? <small className="vf-crit" role="alert">1 to 65535</small> : null}</div>
            <div className="vf-field"><label htmlFor="vf-ready">Ready address (optional)</label><input id="vf-ready" className="kit-input vf-mono" value={ready.value} placeholder="http://localhost:5173/" spellCheck={false} autoComplete="off" onChange={(event) => ready.onChange(event.target.value)} onBlur={ready.onBlur} /></div>
          </div>
          <div className="vf-field" data-wide><label htmlFor="vf-notes">How to use your app (VERIFY.md)</label><textarea id="vf-notes" className="kit-input vf-area" rows={5} maxLength={VERIFY_LIMITS.verifyMd} value={notes.value} placeholder="Sign in as demo@example.com. The cart is at /cart." onChange={(event) => notes.onChange(event.target.value)} onBlur={notes.onBlur} /></div>
        </div>
      </Group>
      <Group title="Saved setup" hint="Your main branch, installed and ready to start.">
        <ModernRows>
          <ModernRow title={<span className="vf-health">Health<VerifyPill tone={health.tone}>{health.label}</VerifyPill></span>} hint={summary.snapshot.health === "none" ? "Press Test boot to check it." : undefined}>
            {summary.snapshot.detail ? <pre className="vf-detail-text" tabIndex={0}>{summary.snapshot.detail}</pre> : null}
          </ModernRow>
          <ModernRow title="Refresh it" hint={`For ${BRAND.CLOUD_NAME}. Your own computers always start from the newest code.`} control={<SettingsSelect ariaLabel="Refresh it" value={app.snapshotRefreshPolicy} options={POLICIES} onChange={(snapshotRefreshPolicy) => void set({ snapshotRefreshPolicy })} />} />
        </ModernRows>
      </Group>
    </>
  );
}

/** The four checks of a start, in order. While it runs, none has an answer yet. */
function BootResult({ test }: { test: VerifyBootTest | null }) {
  const byId = new Map(test?.tiers.map((tier) => [tier.tier, tier]) ?? []);
  return (
    <div className="kit-panel vf-boot" role="status" aria-label="Test boot">
      <ol>
        {TIER_IDS.map((id) => {
          const tier = byId.get(id);
          const status = !test ? "running" : tier?.status ?? "skipped";
          return (
            <li key={id} data-status={status}>
              <i>{status === "running" ? <CircleNotch size={12} className="animate-spin" aria-label="Testing" /> : status === "passed" ? <Check size={11} weight="bold" aria-label="Passed" /> : status === "failed" ? <X size={11} weight="bold" aria-label="Failed" /> : <Minus size={11} weight="bold" aria-label="Not tested" />}</i>
              <b>{TIERS[id].name}</b><span>{tier?.detail ?? (test && status === "skipped" ? (id === "smoke" ? "No check commands yet" : "Not tested") : TIERS[id].hint)}</span>
            </li>
          );
        })}
      </ol>
      {test ? <p data-ok={test.ok || undefined}><b>{!test.ok ? "Your app didn't start." : byId.get("port")?.status === "passed" ? "Your app starts." : "Installed. Add a start command and a port to test your app."}</b></p> : <p>Installing and starting your main branch. This can take a few minutes.</p>}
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
  // A picked name that the computer does not list (any more) stays visible, so it can be taken off.
  const names = [...new Set([...picked, ...(known ? read.secrets.map((secret) => secret.name) : [])])].sort();
  const has = new Set(read.secrets.map((secret) => secret.name));
  return (
    <Group title="Secrets" hint="Given to your app when it starts. Never saved with the setup, never for forks." aside={<Link className="kit-btn" data-size="sm" to={settingsRouteFor("passwords.secrets")}><Key size={12} aria-hidden />Manage secrets</Link>}>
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
      ) : <div className="kit-panel vf-rules-none"><Key size={20} weight="duotone" aria-hidden /><span>{!pin ? "Its computer is offline, so its secrets can't be listed." : !known ? "Loading…" : read.failed ? "Its computer didn't list its secrets." : "This project has no secrets."}</span></div>}
    </Group>
  );
}

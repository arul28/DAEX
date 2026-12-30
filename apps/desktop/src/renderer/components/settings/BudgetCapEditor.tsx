import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AccountSpendTotals } from "../../../../../account-directory/src/cloud/contract";
import type { BudgetCapConfig } from "../../../shared/types";
import { GROK_BUILD_CLOUD_VISIBLE } from "../../../shared/grokBuildCloud";
import {
  SPEND_CAP_PROVIDERS,
  SPEND_CAP_SETTING_KEY,
  canCap,
  deviceTimeZone,
  formatUsd,
  isDollarKind,
  normalizeSpendCapRule,
  normalizeSpendCapSettings,
  percentWindowOf,
  ruleSpent,
  spendCapFromLegacy,
  spendCapKindLabel,
  spendCapProviderLabel,
  spendPeriodStart,
  type CountedSpendCapRule,
  type SpendCapChoice,
  type SpendCapCounts,
  type SpendCapKind,
  type SpendCapSettings,
} from "../../../shared/spendCap";
import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { COLORS, SANS_FONT } from "../lanes/laneDesignTokens";
import { ModernRow, ModernRows, ModernSection, SettingsNumber, SettingsSelect } from "./primitives";
import { ProjectCopyBlock, useSettingsProjectPin, withProjectSettingsBound } from "./ProjectCopyScope";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import { InlineErrorNotice } from "../ui/notice";
import { useProjectPageShown } from "../../lib/projectPageShown";
import { BRAND } from "../../../shared/brand";
import { useActiveRepositoryTab } from "../../state/repositoryScope";
import { useAccountStatus } from "../../lib/account";
import { isWebClientMode } from "../../lib/webClientMode";
import { useAdeCloudAccountRead } from "../../lib/adeCloudAccountRead";

/**
 * The spend cap (ADE-233), Settings › Usage.
 *
 * A signed-in GitHub project keeps its cap on the account (the repository
 * row and the all-projects row of the account settings store), so it works
 * the same from any computer, the web and the phone, and every computer
 * checks it. Spend so far is the account server's count across computers.
 * A folder with no GitHub repository, or a desktop that is signed out, keeps
 * this computer's cap in `local.yaml` through the project's copy.
 *
 * Still a Save button: a half-typed rule saved on keystroke would block real
 * work on every computer.
 */

type CapDraft = CountedSpendCapRule & { rowId: string };

const KIND_OPTIONS: SpendCapKind[] = ["usd-per-week", "usd-per-day", "weekly-percent", "five-hour-percent", "monthly-percent"];
const CHOICE_OPTIONS: Array<{ value: SpendCapChoice; label: string }> = [
  { value: "block", label: "Block" },
  { value: "warn", label: "Warn" },
];

const fieldLabelStyle: React.CSSProperties = { fontFamily: SANS_FONT, fontSize: 11, color: COLORS.textMuted };

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: "grid", gap: 6, minWidth: 0 }}>
      <span style={fieldLabelStyle}>{label}</span>
      {children}
    </label>
  );
}

let draftSeq = 0;
function toDrafts(rules: CountedSpendCapRule[]): CapDraft[] {
  return rules.map((rule) => ({ ...rule, rowId: `cap-${draftSeq++}` }));
}

/** The same caps in any order, ignoring row and rule ids: another computer stored this very draft. */
function sameCaps(rules: readonly CountedSpendCapRule[], caps: readonly CountedSpendCapRule[]): boolean {
  const shapes = (list: readonly CountedSpendCapRule[]) =>
    list.map((cap) => [cap.kind, cap.provider, Number(cap.limit), cap.chats, cap.automations, cap.counts, cap.automationRuleId ?? "", cap.loginId ?? ""].join("\u0000")).sort().join("\n");
  return rules.length === caps.length && shapes(rules) === shapes(caps);
}

/** Providers a rule of `kind` can count, for its picker. */
function providerOptions(kind: SpendCapKind, current: string): Array<{ value: string; label: string }> {
  const rows = SPEND_CAP_PROVIDERS.filter((row) => canCap(kind, row.provider) && (GROK_BUILD_CLOUD_VISIBLE || row.provider !== "cursor"));
  const options = [{ value: "any", label: "Any provider" }, ...rows.map((row) => ({ value: row.provider, label: row.label }))];
  if (!options.some((option) => option.value === current)) options.push({ value: current, label: `${spendCapProviderLabel(current)} (not counted)` });
  return options;
}

/** "Can't be capped" for a kind: the providers that report nothing for it, with why. */
function notCountedLine(kind: SpendCapKind): string | null {
  const window = percentWindowOf(kind);
  const missing = SPEND_CAP_PROVIDERS.filter((row) => !canCap(kind, row.provider) && (GROK_BUILD_CLOUD_VISIBLE || row.provider !== "cursor"));
  if (!missing.length) return null;
  const names = missing.map((row) => row.label).join(", ");
  return window
    ? `Can't be capped this way: ${names}. ${missing.length === 1 ? "It doesn't" : "They don't"} report a ${window === "five_hour" ? "5-hour" : window} plan window.`
    : `Can't be capped in dollars: ${names}. ${missing.length === 1 ? "It runs" : "They run"} on a plan or ${missing.length === 1 ? "doesn't" : "don't"} report what a turn costs.`;
}

/** A cap in one line: "$20.00 a week", "80% of the weekly window". */
function capTitle(cap: CapDraft): string {
  const limit = Number(cap.limit) || 0;
  switch (cap.kind) {
    case "usd-per-day": return `${formatUsd(limit)} a day`;
    case "usd-per-week": return `${formatUsd(limit)} a week`;
    case "usd-per-run": return `${formatUsd(limit)} a run`;
    case "five-hour-percent": return `${limit}% of the 5-hour window`;
    case "weekly-percent": return `${limit}% of the weekly window`;
    case "monthly-percent": return `${limit}% of the monthly window`;
  }
}

/** What the cap counts and what it does, under its title. */
function capSummary(cap: CapDraft, allowAllProjects: boolean): string {
  const does = cap.chats === cap.automations
    ? `${cap.chats === "block" ? "Blocks" : "Warns"} your chats and automations`
    : cap.chats === "block"
      ? "Blocks your chats, warns automations"
      : "Warns your chats, blocks automations";
  return [
    spendCapProviderLabel(cap.provider),
    ...(allowAllProjects ? [cap.counts === "all-projects" ? "All projects" : "This project"] : []),
    does,
  ].join(" · ");
}

/** Spend so far: the totals each row's rules count in (one zone per row, usually the same). */
type SpendView = { project: AccountSpendTotals["project"]; allProjects: AccountSpendTotals["allProjects"] | null } | null;

function spentLine(cap: CapDraft, spend: SpendView): string | null {
  if (!spend || !isDollarKind(cap.kind) || cap.kind === "usd-per-run") return null;
  const scope = cap.counts === "all-projects" ? spend.allProjects : spend.project;
  if (!scope) return null;
  const spent = ruleSpent(cap, { project: scope, allProjects: scope });
  if (!spent) return null;
  return `${formatUsd(spent.usd)} of ${formatUsd(Number(cap.limit) || 0)} spent ${cap.kind === "usd-per-day" ? "today" : "this week"}${spent.estimated ? " (estimated)" : ""}`;
}

export function BudgetCapEditor({
  rules,
  note,
  timeZone,
  allowAllProjects,
  spend,
  spendHint,
  className,
  saving = false,
  saveError = null,
  onResetError = null,
  onSave,
}: {
  rules: CountedSpendCapRule[];
  note?: string | null;
  timeZone: string | null;
  /** False for this computer's cap: an all-projects cap belongs to the account. */
  allowAllProjects: boolean;
  spend: SpendView;
  /** One line about spend so far (loading, couldn't load, or why there is none). */
  spendHint?: string | null;
  className?: string;
  saving?: boolean;
  saveError?: string | null;
  onResetError?: (() => void) | null;
  onSave?: ((rules: CountedSpendCapRule[]) => Promise<void> | void) | null;
}) {
  const [caps, setCaps] = useState<CapDraft[]>(() => toDrafts(rules));
  const [dirty, setDirty] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  // The caps whose fields are open, by rule id, so a reload of the same caps keeps them open.
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(() => new Set());
  // The draft the last Save sent, while no edit has followed it. The store
  // keeps a cleaned copy (a zero limit dropped, a limit rounded), so the
  // saved caps can differ from it and still be this save.
  const submitted = useRef<CapDraft[] | null>(null);

  // The stored caps changed (a save here, or another computer, the phone or
  // the web): show them, unless a save is in flight or failed, or this draft
  // has edits the person has not saved.
  useEffect(() => {
    if (saving) return;
    if (saveError) {
      submitted.current = null;
      return;
    }
    if (dirty && caps !== submitted.current && !sameCaps(rules, caps)) return;
    // This save is stored: its fields close again.
    if (submitted.current) setOpenIds(new Set());
    submitted.current = null;
    setCaps(toDrafts(rules));
    setDirty(false);
    setValidationError(null);
    // Only a new `rules` resets the draft; an edit must not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rules]);

  // A failed save leaves the draft unsaved: a later reload must not replace it.
  useEffect(() => {
    if (saveError) submitted.current = null;
  }, [saveError]);

  const updateCap = (rowId: string, patch: Partial<CapDraft>) => {
    setCaps((current) => current.map((cap) => {
      if (cap.rowId !== rowId) return cap;
      const next = { ...cap, ...patch };
      // A percent cap of more than 100 means nothing. A new kind the provider
      // can't count shows "any" in the picker; any other edit keeps the
      // provider as saved, even one marked "not counted".
      if (percentWindowOf(next.kind) && next.limit > 100) next.limit = 100;
      if (patch.kind !== undefined && next.provider !== "any" && !canCap(next.kind, next.provider)) next.provider = "any";
      return next;
    }));
    setValidationError(null);
    setDirty(true);
  };

  const zoneLine = timeZone
    ? `Days start at midnight and weeks on Monday, in ${timeZone}.`
    : `Days start at midnight and weeks on Monday, in each computer's own time zone until the cap is saved (then ${deviceTimeZone()}).`;

  // Not `dirty`: a value typed and put back is not a change.
  const changed = !sameCaps(rules, caps);

  const toggleOpen = (id: string) => {
    setOpenIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const addCap = () => {
    const id = `cap-${Date.now().toString(36)}`;
    setCaps((current) => [
      ...current,
      {
        rowId: `new-${draftSeq++}`,
        id,
        counts: "project",
        kind: "usd-per-week",
        provider: "any",
        limit: 20,
        chats: "block",
        automations: "block",
      },
    ]);
    setOpenIds((current) => new Set(current).add(id));
    setDirty(true);
  };

  return (
    <div className={className}>
      <ModernSection
        group="Budget"
        title="Spend cap"
        hint={(
          <>
            Warn or block agents once this project spends what you set: dollars for pay-per-use turns (an API key, or a turn routed away from a plan), or a percent of a plan&apos;s window.
            {spendHint ? <span style={{ display: "block", marginTop: 4 }}>{spendHint}</span> : null}
          </>
        )}
        actions={changed ? <span className="kit-tag" data-tone="warn">Unsaved</span> : null}
      >
        {note ? <p className="ade-modern-muted" data-testid="spend-cap-note">{note}</p> : null}
        <ModernRows>
          {caps.map((cap) => {
            const spent = spentLine(cap, spend);
            const notCounted = notCountedLine(cap.kind);
            const kindOptions = [...KIND_OPTIONS, ...(KIND_OPTIONS.includes(cap.kind) ? [] : [cap.kind])];
            const open = openIds.has(cap.id);
            const title = capTitle(cap);
            return (
              <ModernRow
                key={cap.rowId}
                title={title}
                hint={(
                  <>
                    {capSummary(cap, allowAllProjects)}
                    {spent ? <span style={{ display: "block" }} data-testid="spend-cap-spent">{spent}</span> : null}
                    {cap.automationRuleId ? <span style={{ display: "block" }}>Only the automation rule {cap.automationRuleId}.</span> : null}
                    {cap.kind === "usd-per-run" ? <span style={{ display: "block" }}>Per-run caps aren&apos;t counted yet: {BRAND.NAME} doesn&apos;t track one run&apos;s dollars, so this cap never stops a run. New caps can&apos;t be per-run.</span> : null}
                  </>
                )}
                control={(
                  <>
                    <button
                      type="button"
                      className="ade-modern-btn"
                      aria-expanded={open}
                      aria-label={`${open ? "Close" : "Edit"} the cap of ${title}`}
                      onClick={() => toggleOpen(cap.id)}
                    >
                      {open ? "Close" : "Edit"}
                    </button>
                    <button
                      type="button"
                      className="ade-modern-btn"
                      aria-label={`Remove the cap of ${title}`}
                      onClick={() => {
                        setCaps((current) => current.filter((entry) => entry.rowId !== cap.rowId));
                        setValidationError(null);
                        setDirty(true);
                      }}
                    >
                      Remove
                    </button>
                  </>
                )}
              >
                {open ? (
                  <div data-testid="spend-cap-rule" style={{ display: "grid", gap: 12 }}>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12 }}>
                      {allowAllProjects ? (
                        <Field label="Counts">
                          <SettingsSelect
                            ariaLabel="What the cap counts"
                            value={cap.counts}
                            onChange={(next) => updateCap(cap.rowId, { counts: next as SpendCapCounts })}
                            options={[{ value: "project", label: "This project" }, { value: "all-projects", label: "All projects" }]}
                          />
                        </Field>
                      ) : null}
                      <Field label="Cap">
                        <SettingsSelect
                          ariaLabel="Cap kind"
                          value={cap.kind}
                          onChange={(next) => updateCap(cap.rowId, { kind: next as SpendCapKind })}
                          options={kindOptions.map((kind) => ({ value: kind as string, label: spendCapKindLabel(kind) }))}
                        />
                      </Field>
                      <Field label="Provider">
                        <SettingsSelect
                          ariaLabel="Cap provider"
                          value={cap.provider}
                          onChange={(next) => updateCap(cap.rowId, { provider: next })}
                          options={providerOptions(cap.kind, cap.provider)}
                        />
                      </Field>
                      <Field label={percentWindowOf(cap.kind) ? "Limit (%)" : "Limit ($)"}>
                        <SettingsNumber
                          ariaLabel="Cap limit"
                          value={Number(cap.limit)}
                          min={0}
                          max={percentWindowOf(cap.kind) ? 100 : undefined}
                          step={percentWindowOf(cap.kind) ? 1 : 0.5}
                          commitOnBlur
                          onChange={(next) => updateCap(cap.rowId, { limit: next })}
                        />
                      </Field>
                      <Field label="Your chats">
                        <SettingsSelect
                          ariaLabel="What your chats do at the cap"
                          value={cap.chats}
                          onChange={(next) => updateCap(cap.rowId, { chats: next as SpendCapChoice })}
                          options={CHOICE_OPTIONS}
                        />
                      </Field>
                      <Field label="Automations">
                        <SettingsSelect
                          ariaLabel="What automations do at the cap"
                          value={cap.automations}
                          onChange={(next) => updateCap(cap.rowId, { automations: next as SpendCapChoice })}
                          options={CHOICE_OPTIONS}
                        />
                      </Field>
                    </div>
                    {cap.counts === "all-projects" && isDollarKind(cap.kind) ? <p className="ade-modern-muted">Counts projects on GitHub only: a folder with no GitHub repository doesn&apos;t report its dollars.</p> : null}
                    {notCounted ? <p className="ade-modern-muted">{notCounted}</p> : null}
                  </div>
                ) : null}
              </ModernRow>
            );
          })}
          <ModernRow
            title={caps.length === 0 ? "No spend cap" : "Another cap"}
            hint={caps.length === 0 ? "Agents run without one." : "Each cap is checked on its own."}
            control={<button type="button" className="ade-modern-btn" onClick={addCap} disabled={!onSave}>Add a cap</button>}
          />
        </ModernRows>

        {validationError || saveError ? <InlineErrorNotice id="settings-budget-cap-save" message={validationError ?? saveError!} /> : null}

        {/* Only while the draft differs, or when a failed save/cleanup can be retried:
            a half-typed cap must not stop agents, so it is saved by hand. */}
        {changed || saving || Boolean(saveError) ? (
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            {changed ? (
              <button
                type="button"
                className="ade-modern-btn"
                onClick={() => {
                  setCaps(toDrafts(rules));
                  setOpenIds(new Set());
                  setValidationError(null);
                  setDirty(false);
                  submitted.current = null;
                  onResetError?.();
                }}
                disabled={saving}
              >
                Reset
              </button>
            ) : null}
            <button
              type="button"
              className="ade-modern-btn"
              data-tone="primary"
              onClick={() => {
                const invalid = caps.filter((cap) => {
                  const limit = Number(cap.limit);
                  const percent = percentWindowOf(cap.kind) != null;
                  if (!Number.isFinite(limit) || (percent && limit > 100)) return true;
                  return normalizeSpendCapRule({ ...cap, limit }) == null;
                });
                if (invalid.length > 0) {
                  setOpenIds((current) => {
                    const next = new Set(current);
                    for (const cap of invalid) next.add(cap.id);
                    return next;
                  });
                  setValidationError("Every spend cap must be at least $0.01 (or 0.1% for plan windows). Remove a cap if you no longer want it.");
                  return;
                }
                setValidationError(null);
                submitted.current = caps;
                void onSave?.(caps.map(({ rowId: _rowId, ...cap }) => ({ ...cap, limit: Number(cap.limit) })));
              }}
              disabled={saving || !onSave}
            >
              {saving ? "Saving…" : changed ? "Save" : "Try again"}
            </button>
          </div>
        ) : null}

        <p className="ade-modern-muted">
          {allowAllProjects
            ? `Counts every computer, ${BRAND.CLOUD_NAME} included. Two computers spending at once may go a little over: each checks before a turn, and a turn already running always finishes.`
            : "Counts one computer's turns of this project. A turn already running always finishes."}
          {" "}CLI sessions are warned, not stopped, and {BRAND.NAME} can&apos;t see what a CLI turn costs. Local models are free and never capped. {zoneLine}
        </p>
      </ModernSection>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The settings row: where the cap is kept
// ---------------------------------------------------------------------------

type Loaded = {
  rules: CountedSpendCapRule[];
  note: string | null;
  /** The zone shown under the editor: the project row's, else the all-projects row's. */
  timeZone: string | null;
  /** Each row's own zone: its rules count days and weeks there. */
  projectZone: string | null;
  allZone: string | null;
};

function withCounts(settings: SpendCapSettings | null, counts: SpendCapCounts): CountedSpendCapRule[] {
  return (settings?.caps ?? []).map((rule) => ({ ...rule, counts }));
}

/** One row's rules as stored. A row keeps the zone it was saved in; a new row takes this device's. */
function settingsOf(rules: CountedSpendCapRule[], counts: SpendCapCounts, timeZone?: string | null): SpendCapSettings | null {
  const caps = rules.filter((rule) => rule.counts === counts).map(({ counts: _counts, ...rule }) => rule);
  if (!caps.length) return null;
  return normalizeSpendCapSettings({ v: 1, caps, timeZone: timeZone ?? deviceTimeZone() });
}

/**
 * The spend cap as a settings row. A signed-in GitHub project: the account's
 * rows, from any computer, the web or the phone. Otherwise this computer's
 * cap through the project's copy.
 */
export function BudgetCapSettings() {
  const tab = useActiveRepositoryTab();
  const repoKeys = tab?.kind === "account" ? tab.repoKeys : null;
  const web = isWebClientMode();
  const { status, loading } = useAccountStatus();
  const signedIn = web || status.signedIn;
  let content: React.ReactNode;
  if (repoKeys?.length && signedIn) content = <AccountSpendCap key={repoKeys.join("\n")} repoKeys={repoKeys} />;
  else if (web) content = <BudgetSection hint={tab ? "This project has no GitHub repository, so its spend cap lives on the computer that has it. Set it there." : "Open a project to set its spend cap."} />;
  else if (!tab) content = <BudgetSection hint="Open a project to set its spend cap." />;
  else if (loading && repoKeys?.length) content = <BudgetLoading />;
  else content = <ComputerSpendCap reason={repoKeys?.length ? "signed_out" : "no_repository"} />;

  // Keep one stable anchor wrapper across loading and loaded states so links to `#budget-cap`
  // never lose their scroll target or flash when the cap data arrives.
  return (
    <div id="budget-cap" data-settings-anchor="budget-cap" style={{ scrollMarginTop: 16 }}>
      {content}
    </div>
  );
}

/**
 * The account's spend so far for the rules' periods (Today, This week), read
 * from the account server in each row's own zone, and the line under the
 * editor that says where it comes from. Reads only when a dollar rule needs it.
 */
function useSpendSoFar(loaded: Loaded | null, writeKey: string, reloadNonce: number): { spend: SpendView; spendHint: string | null } {
  // "Today" and "this week" move on while the page stays open: read the clock
  // again whenever the window comes back, so a page left open past midnight
  // does not show yesterday.
  const pageShown = useProjectPageShown();
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!pageShown) return undefined;
    const refresh = () => {
      if (document.visibilityState !== "hidden") setNowMs(Date.now());
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [pageShown]);
  useEffect(() => setNowMs(Date.now()), [reloadNonce]);
  // Each row's rules count in that row's zone, as the check does (`budgetCapService.ts`).
  const device = deviceTimeZone();
  const projectZone = loaded?.projectZone ?? loaded?.allZone ?? device;
  const allZone = loaded?.allZone ?? loaded?.projectZone ?? device;
  const wantsDollars = (counts: SpendCapCounts) => Boolean(loaded?.rules.some((rule) => rule.counts === counts && (rule.kind === "usd-per-day" || rule.kind === "usd-per-week")));
  const projectPeriod = useMemo(() => ({ dayStart: spendPeriodStart("day", nowMs, projectZone), weekStart: spendPeriodStart("week", nowMs, projectZone) }), [nowMs, projectZone]);
  const allPeriod = useMemo(() => ({ dayStart: spendPeriodStart("day", nowMs, allZone), weekStart: spendPeriodStart("week", nowMs, allZone) }), [nowMs, allZone]);
  const sameZone = projectZone === allZone;
  const wantsProject = wantsDollars("project") || (sameZone && wantsDollars("all-projects"));
  const wantsAll = !sameZone && wantsDollars("all-projects");
  const { state: projectTotals } = useAdeCloudAccountRead(
    wantsProject ? { call: "spendTotals" as const, repoKey: writeKey, ...projectPeriod } : null,
  );
  const { state: allTotals } = useAdeCloudAccountRead(
    wantsAll ? { call: "spendTotals" as const, repoKey: writeKey, ...allPeriod } : null,
  );
  const allSource = sameZone ? projectTotals : allTotals;
  const spend: SpendView = projectTotals.status === "ready" || allSource.status === "ready"
    ? {
        project: projectTotals.status === "ready" ? projectTotals.data.project : null,
        allProjects: allSource.status === "ready" ? allSource.data.allProjects : null,
      }
    : null;
  const totals = wantsProject ? projectTotals : allTotals;
  const machines = totals.status === "ready" ? Math.max(1, totals.data.project?.week.machines ?? totals.data.allProjects.week.machines) : 0;
  const spendHint = !wantsProject && !wantsAll
    ? null
    : totals.status === "ready"
      ? `Spent so far across ${machines} computer${machines === 1 ? "" : "s"}.`
      : totals.status === "failed"
        ? `Couldn't read spend so far: ${totals.message}`
        : totals.status === "unsupported"
          ? "Spend so far shows once your account server counts it."
          : "Reading spend so far…";
  return { spend, spendHint };
}

function AccountSpendCap({ repoKeys }: { repoKeys: readonly string[] }) {
  const writeKey = repoKeys[0]!;
  const keysId = repoKeys.join("\n");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed" | "unavailable">("loading");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pendingAliasCleanup, setPendingAliasCleanup] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const savingRef = useRef(false);
  const deferredReloadRef = useRef(false);

  useEffect(() => {
    const store = window.ade?.accountSettings;
    if (!store) {
      setStatus("failed");
      setLoadError(`${BRAND.NAME} can't reach your account settings here.`);
      return;
    }
    let cancelled = false;
    setStatus((current) => (current === "ready" ? current : "loading"));
    void (async () => {
      try {
        let project: SpendCapSettings | null = null;
        for (const scope of keysId.split("\n")) {
          const answer = await store.get({ scope, key: SPEND_CAP_SETTING_KEY });
          // No account settings on this computer's brain (it runs without
          // account sync): its checks use this computer's cap, so this page does too.
          if (!answer.ok && "unavailable" in answer) {
            if (!cancelled) setStatus("unavailable");
            return;
          }
          if (!answer.ok) throw new Error(answer.message);
          if (answer.value !== undefined && answer.value !== null) {
            project = normalizeSpendCapSettings(answer.value);
            break;
          }
        }
        const all = await store.get({ scope: ACCOUNT_SCOPE_ALL, key: SPEND_CAP_SETTING_KEY });
        if (!all.ok) throw new Error(all.message);
        const everywhere = normalizeSpendCapSettings(all.value);
        if (cancelled) return;
        setLoaded({
          rules: [...withCounts(project, "project"), ...withCounts(everywhere, "all-projects")],
          note: project?.note ?? everywhere?.note ?? null,
          timeZone: project?.timeZone ?? everywhere?.timeZone ?? null,
          projectZone: project?.timeZone ?? null,
          allZone: everywhere?.timeZone ?? null,
        });
        setLoadError(null);
        setStatus("ready");
      } catch (caught) {
        if (cancelled || savingRef.current) return;
        setLoadError(caught instanceof Error ? caught.message : `${BRAND.NAME} could not load the spend cap.`);
        // Once the editor has loaded, keep status "ready" across transient refresh
        // failures (for example after a partial save) so Save retries still work.
        setStatus((current) => (current === "ready" ? "ready" : "failed"));
      }
    })();
    return () => { cancelled = true; };
  }, [keysId, reloadNonce]);

  // Another computer, the phone or the web changed it: read again.
  // Defer notifications while a multi-scope save is in flight so an intermediate
  // write never reloads half-saved state and clobbers the user's draft.
  useEffect(() => {
    const off = window.ade?.accountSettings?.onChanged?.(() => {
      if (savingRef.current) {
        deferredReloadRef.current = true;
        return;
      }
      setReloadNonce((value) => value + 1);
    });
    return () => off?.();
  }, []);

  const { spend, spendHint } = useSpendSoFar(loaded, writeKey, reloadNonce);

  const onSave = useCallback(async (rules: CountedSpendCapRule[]) => {
    const store = window.ade?.accountSettings;
    if (!store || status !== "ready") return;
    savingRef.current = true;
    deferredReloadRef.current = false;
    setSaving(true);
    setSaveError(null);
    setLoadError(null);
    let wroteAny = false;
    let inAliasCleanup = false;
    let triggeredReload = false;
    try {
      const before = loaded?.rules ?? [];
      const rowsOf = (list: readonly CountedSpendCapRule[], counts: SpendCapCounts) => list.filter((rule) => rule.counts === counts);
      // Only a row the person changed is written: an untouched row keeps its
      // zone and any newer value another computer saved.
      const changed = (counts: SpendCapCounts) => !sameCaps(rowsOf(before, counts), rowsOf(rules, counts));
      const projectChanged = changed("project");
      // Write non-empty scopes before removing empty ones so a partial save
      // failure never leaves the account uncapped while replacing a scope.
      const writes = (
        [
          { scope: writeKey, counts: "project" as const, zone: loaded?.projectZone },
          { scope: ACCOUNT_SCOPE_ALL, counts: "all-projects" as const, zone: loaded?.allZone },
        ]
      )
        .filter((entry) => changed(entry.counts))
        .map((entry) => ({ ...entry, value: settingsOf(rules, entry.counts, entry.zone) }))
        .sort((left, right) => Number(left.value == null) - Number(right.value == null));
      for (const { scope, value } of writes) {
        const answer = value
          ? await store.set({ scope, key: SPEND_CAP_SETTING_KEY, value })
          : store.remove
            ? await store.remove({ scope, key: SPEND_CAP_SETTING_KEY })
            : await store.set({ scope, key: SPEND_CAP_SETTING_KEY, value: { v: 1, caps: [] } });
        if (!answer.ok) throw new Error(answer.message);
        wroteAny = true;
      }
      // Older addresses of a renamed repository hold no cap of their own any
      // more. One left behind comes back when the new address is empty, so a
      // failed removal fails the save, and Save/Try again retries cleanup.
      const legacyScopes = projectChanged || pendingAliasCleanup ? keysId.split("\n").slice(1) : [];
      if (legacyScopes.length > 0) {
        inAliasCleanup = true;
        for (const scope of legacyScopes) {
          const removed = await store.remove?.({ scope, key: SPEND_CAP_SETTING_KEY });
          if (removed && !removed.ok) throw new Error(removed.message);
          if (removed) wroteAny = true;
        }
        inAliasCleanup = false;
      }
      setPendingAliasCleanup(false);
      void store.sync?.();
      triggeredReload = true;
      setReloadNonce((value) => value + 1);
    } catch (caught) {
      if (inAliasCleanup) setPendingAliasCleanup(true);
      setSaveError(caught instanceof Error ? caught.message : `${BRAND.NAME} could not save the spend cap.`);
      // If an earlier scope write succeeded before a later one failed, reload
      // the true server state so Reset and dirty checks stay accurate.
      if (wroteAny) {
        triggeredReload = true;
        setReloadNonce((value) => value + 1);
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
      if (deferredReloadRef.current && !triggeredReload) {
        setReloadNonce((value) => value + 1);
      }
      deferredReloadRef.current = false;
    }
  }, [keysId, loaded, pendingAliasCleanup, status, writeKey]);

  const error = saveError ?? loadError;

  if (status === "unavailable") return <ComputerSpendCap reason="account_unavailable" />;
  if (status === "loading" && !loaded) return <BudgetLoading />;
  if (status === "failed" && !loaded) {
    return (
      <BudgetLoadFailed
        message={error}
        onRetry={() => {
          setLoadError(null);
          setReloadNonce((value) => value + 1);
        }}
      />
    );
  }
  return (
    <BudgetCapEditor
      rules={loaded?.rules ?? []}
      note={loaded?.note ?? null}
      timeZone={loaded?.timeZone ?? null}
      allowAllProjects
      spend={spend}
      spendHint={spendHint}
      saving={saving}
      saveError={error}
      onResetError={!pendingAliasCleanup ? () => {
        setSaveError(null);
        setLoadError(null);
      } : null}
      onSave={onSave}
    />
  );
}

type ComputerCapReason = "signed_out" | "no_repository" | "account_unavailable";

/** One computer's cap. Usage is not a project page, so it picks the project's copy here: the tab's, by default. */
function ComputerSpendCap({ reason }: { reason: ComputerCapReason }) {
  return <ProjectCopyBlock page="stats"><CopySpendCap reason={reason} /></ProjectCopyBlock>;
}

/** The copy's cap (`local.yaml`), read and written on the copy's computer. */
function CopySpendCap({ reason }: { reason: ComputerCapReason }) {
  const scope = useSettingsMachineScope();
  const projectPin = useSettingsProjectPin();
  const projectPinKey = projectPin?.key ?? null;
  const [config, setConfig] = useState<BudgetCapConfig | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    if (!projectPin) {
      setConfig(null);
      setStatus("failed");
      return;
    }
    let cancelled = false;
    setStatus("loading");
    setSaveError(null);
    withProjectSettingsBound(window.ade.usage.getBudgetConfig(projectPin), scope.machineName, scope.isThisMachine)
      .then((next) => {
        if (cancelled) return;
        setConfig(next);
        setStatus("ready");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setSaveError(error instanceof Error ? error.message : `${BRAND.NAME} could not load the spend cap.`);
        setStatus("failed");
      });
    return () => { cancelled = true; };
    // The settings subtree remounts when the machine or project copy changes;
    // `projectPinKey` is this mount's copy.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectPinKey, scope.machineName, scope.isThisMachine, reloadNonce]);

  const local = useMemo(() => spendCapFromLegacy(config), [config]);
  const rules = useMemo(() => withCounts(local, "project"), [local]);

  const onSave = useCallback(async (next: CountedSpendCapRule[]) => {
    // Never write after a failed load: an empty form must not replace a cap this page could not read.
    if (!projectPin || status !== "ready") return;
    setSaving(true);
    setSaveError(null);
    try {
      const spendCap = settingsOf(next, "project") ?? { v: 1 as const, caps: [], timeZone: deviceTimeZone() };
      setConfig(await withProjectSettingsBound(
        window.ade.usage.saveBudgetConfig({ ...(config ?? {}), spendCap }, projectPin),
        scope.machineName,
        scope.isThisMachine,
      ));
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : `${BRAND.NAME} could not save the spend cap.`);
    } finally {
      setSaving(false);
    }
  }, [config, projectPin, scope.machineName, scope.isThisMachine, status]);

  const computer = scope.isThisMachine ? "this computer" : scope.machineName;
  const why = reason === "signed_out"
    ? `Sign in to ${BRAND.NAME} and this cap follows the project to every computer. Until then it is ${computer}'s, and counts ${computer}'s turns.`
    : reason === "account_unavailable"
      ? `${BRAND.NAME}'s background service here runs without your account's settings, so this cap is ${computer}'s and counts ${computer}'s turns.`
      : `This folder has no GitHub repository, so its spend cap stays on ${computer} and counts ${computer}'s turns.`;

  if (!projectPin) {
    return <BudgetSection hint={`${why} ${scope.online ? "Open this project on a computer to set it." : `${scope.machineName} is offline.`}`} />;
  }
  if (status === "loading") return <BudgetLoading />;
  if (status === "failed") return <BudgetLoadFailed message={saveError} onRetry={() => setReloadNonce((value) => value + 1)} />;
  return (
    <BudgetCapEditor
      rules={rules}
      note={local?.note ?? null}
      timeZone={local?.timeZone ?? null}
      allowAllProjects={false}
      spend={null}
      spendHint={why}
      saving={saving}
      saveError={saveError}
      onResetError={() => setSaveError(null)}
      onSave={onSave}
    />
  );
}

/** The spend cap's settings row, for the states before the editor can render. */
function BudgetSection({ hint, children }: { hint?: string; children?: React.ReactNode }) {
  return (
    <ModernSection group="Budget" title="Spend cap" hint={hint}>
      {children ?? null}
    </ModernSection>
  );
}

/** The spend cap's settings row while its cap is read. */
function BudgetLoading() {
  return (
    <BudgetSection>
      <div role="status" aria-label="Loading the spend cap" className="h-14 w-full animate-pulse rounded-lg bg-muted/20 motion-reduce:animate-none" />
    </BudgetSection>
  );
}

/** The spend cap's settings row when its cap could not be read. */
function BudgetLoadFailed({ message, onRetry }: { message: string | null; onRetry: () => void }) {
  return (
    <BudgetSection hint="Couldn't load the spend cap.">
      <InlineErrorNotice id="settings-budget-cap-load" message={message ?? `${BRAND.NAME} could not load the spend cap.`} />
      <button type="button" className="ade-modern-btn" style={{ alignSelf: "flex-start" }} onClick={onRetry}>Try again</button>
    </BudgetSection>
  );
}

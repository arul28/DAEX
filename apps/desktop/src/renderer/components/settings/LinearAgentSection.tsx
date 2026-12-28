import { plainErrorText } from "../../lib/plainError";
import { PRIMARY_LANE_DISPLAY_NAME } from "../../../shared/laneDisplayName";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowSquareOut, CaretDown, Check, CircleNotch, Copy, Robot } from "@phosphor-icons/react";
import type { AiPermissionSettings, LinearAgentOverview, ModelConfig, OpenProjectBinding } from "../../../shared/types";
import { getModelById } from "../../../shared/modelRegistry";
import { COLORS, SANS_FONT } from "../lanes/laneDesignTokens";
import { ModelPicker } from "../shared/ModelPicker/ModelPicker";
import { ReasoningEffortPicker } from "../shared/ModelPicker/ReasoningEffortPicker";
import { defaultUnattendedModelId, unattendedSubscriptionNotice, UNATTENDED_CLAUDE_NOTICE, UNATTENDED_CODEX_NOTICE } from "../../../shared/unattendedModel";
import { decodeRoutePresetId } from "../../../shared/harnessRoutes";
import { useHarnessPresets } from "./harnesses/useHarnessPresets";
import { RulePermissionPicker } from "../automations/RulePermissionPicker";
import { navigateToAppTarget } from "../../lib/openExternal";
import { confirmDialog } from "../ui/dialog";
import { Banner } from "../ui/notice/Banner";
import { LinearMark } from "../lanes/linearBrand";
import { relativeTimeCompact } from "../../lib/format";
import { buildLinearAgentRuleDraft } from "../automations/templates/templateData";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { IntegrationCard } from "./integrations/IntegrationChrome";
import { linearBrowserSignInAvailable, useLinearSignIn } from "./integrations/linearSignIn";
import { useRereadOnReturn } from "./integrations/useRereadOnReturn";
import { useThisComputerCopyPin } from "../../state/repositoryScope";
import { useProjectComputers } from "./ProjectComputersNotice";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import { requirePin } from "../../state/repositoryScope";
import { showToast } from "../app/toast/toastStore";
import { useProjectPageShown } from "../../lib/projectPageShown";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { BRAND } from "../../../shared/brand";

const LABEL: React.CSSProperties = { fontSize: 11, fontWeight: 500, fontFamily: SANS_FONT, color: COLORS.textMuted };
const TEXT: React.CSSProperties = { fontSize: 12.5, fontFamily: SANS_FONT, color: COLORS.textSecondary };

function ctoApi() {
  const api = window.ade?.cto;
  if (!api) throw new Error(`${BRAND.NAME} is still starting. Try again in a moment.`);
  return api;
}

function laneModeLabel(mode: string | null): string {
  if (mode === "create") return "New lane per issue";
  if (mode === "require-on-trigger") return "Lane from the trigger";
  return PRIMARY_LANE_DISPLAY_NAME;
}

function Field({ label, children, wide = false }: { label: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0, ...(wide ? { gridColumn: "1 / -1" } : null) }}>
      <span style={LABEL}>{label}</span>
      {children}
    </label>
  );
}

/**
 * The "ADE agent" card on Settings › Integrations › Linear. Installs
 * the agent in the workspace, makes the project's delegation rules, and says
 * where delegations from teammates go.
 *
 * The agent belongs to the Linear workspace and the DAEX account, so `pin` is
 * only the way to ask: a computer that has the project, or the account (a DAEX
 * Cloud pin) while none is online. A rule is different: it names a model and
 * works in a copy of the project, so a new one is made on a computer.
 *
 * `viewerIsAdmin` comes from the same machine's Linear connection. Linear lets
 * only workspace admins approve the agent, so a member is offered a note for
 * an admin instead of an Add that Linear would refuse. Null (unknown) keeps Add.
 */
export function LinearAgentSection({ connected, viewerIsAdmin = null, pin = null, project = null }: {
  connected: boolean;
  viewerIsAdmin?: boolean | null;
  pin?: OpenProjectBinding | null;
  /** The project the page is about, for an approval that outlives a change of computer. */
  project?: string | null;
}) {
  const navigate = useNavigate();
  const { isThisMachine, machineName } = useSettingsMachineScope();
  // The rules live in a copy of the project: the page machine's copy, or this
  // computer's copy when the page is about this computer.
  const thisComputerCopyPin = useThisComputerCopyPin();
  const rulePin = isAdeCloudBinding(pin) ? null : pin ?? thisComputerCopyPin;
  const computers = useProjectComputers(!rulePin);
  // The latest pin, read by key: a pin rebuilt for the same computer must not restart a load.
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const [overview, setOverview] = useState<LinearAgentOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const registeredOnceRef = useRef(false);

  const [effectiveModelId, setModelId] = useState(defaultUnattendedModelId);
  const [route, setRoute] = useState<Pick<ModelConfig, "credentialId" | "presetId">>({});
  const { presetById } = useHarnessPresets();
  const source = route.presetId ? (decodeRoutePresetId(route.presetId) ?? presetById(route.presetId))?.source : undefined;
  const notice = source?.kind === "account"
    ? (source.provider === "claude" ? UNATTENDED_CLAUDE_NOTICE : UNATTENDED_CODEX_NOTICE)
    : route.credentialId || source ? null : unattendedSubscriptionNotice(effectiveModelId);
  const [effort, setEffort] = useState<string | null>(null);
  const [permissionConfig, setPermissionConfig] = useState<AiPermissionSettings | undefined>(undefined);
  const [answerMentions, setAnswerMentions] = useState(true);
  const descriptor = effectiveModelId ? getModelById(effectiveModelId) : undefined;
  const hasReasoning = (descriptor?.reasoningTiers?.length ?? 0) > 0;

  // The page stays while the way to ask changes, so an answer from the one before is late.
  const readRef = useRef(0);
  const load = useCallback(async () => {
    const cto = window.ade?.cto;
    if (!cto?.getLinearAgentOverview) {
      setError(`This version of ${BRAND.NAME} can't set up the agent.`);
      return;
    }
    const pin = pinRef.current;
    const read = ++readRef.current;
    setLoading(true);
    try {
      let next = await cto.getLinearAgentOverview(requirePin(pin));
      if (next.status && !next.status.me.registered && !registeredOnceRef.current) {
        registeredOnceRef.current = true;
        next = await cto.registerLinearAgentMember(undefined, requirePin(pin)).catch(() => next);
      }
      if (readRef.current !== read) return;
      setOverview(next);
      setError(null);
    } catch (err) {
      if (readRef.current === read) setError(plainErrorText(err, `Could not load the ${BRAND.NAME} agent.`));
    } finally {
      if (readRef.current === read) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (connected) void load();
  }, [connected, load, pin?.key]);
  // An admin adds the agent from their own computer, and a teammate starts to use it from theirs.
  useRereadOnReturn(() => {
    if (connected) void load();
  });

  const pageShown = useProjectPageShown();
  const install = useLinearSignIn({
    purpose: "agent-install",
    pin,
    project,
    paused: !pageShown,
    onDone: () => void load(),
    onFailed: setError,
  });
  const installing = install.phase === "starting" || install.phase === "waiting";
  const canInstall = linearBrowserSignInAvailable("agent-install");

  // Linear sends the approval back to the computer whose browser opened it, so
  // an admin cannot finish this install from a link; they add ADE from their
  // own ADE. The note also shows under the button: a clipboard that fails
  // quietly (the web client's) still leaves the person something to send.
  const [adminNote, setAdminNote] = useState<string | null>(null);
  const copyNoteForAdmin = useCallback(async (workspace: string) => {
    const note = `Could you add the ${BRAND.NAME} agent to our Linear workspace (${workspace})? Linear lets only workspace admins approve it. In ${BRAND.NAME}, open Settings › Integrations › Linear and click "Add to workspace". After that, anyone on the team who uses ${BRAND.NAME} can assign issues to it.`;
    setAdminNote(note);
    const write = window.ade?.app?.writeClipboardText;
    try {
      if (!write) throw new Error("No clipboard here.");
      await write(note);
      showToast({ tone: "success", title: "Copied a note for an admin", message: "Send it to an admin of your Linear workspace." });
    } catch {
      showToast({ tone: "error", title: "Couldn't copy the note", message: "Copy it from under the button instead." });
    }
  }, []);

  const run = useCallback(async (key: string, work: () => Promise<LinearAgentOverview | void>) => {
    setBusy(key);
    setError(null);
    try {
      const next = await work();
      if (next) {
        // A read that still runs would put the old answer back.
        readRef.current += 1;
        setLoading(false);
        setOverview(next);
      } else await load();
    } catch (err) {
      setError(plainErrorText(err, "That did not work."));
    } finally {
      setBusy(null);
    }
  }, [load]);

  const handleTurnOn = useCallback(() => run("rule", async () => {
    const automations = window.ade?.automations;
    if (!isAdeAvailable(automations?.saveDraft)) throw new Error(`Automations are not available in this ${BRAND.NAME}.`);
    if (!rulePin) throw new Error("No computer with this project is online.");
    const modelConfig: ModelConfig = {
      modelId: effectiveModelId,
      ...route,
      ...(hasReasoning && effort ? { thinkingLevel: effort as ModelConfig["thinkingLevel"] } : {}),
    };
    await automations.saveDraft({
      draft: buildLinearAgentRuleDraft({ name: "Linear agent — delegations", trigger: "linear.agent_delegated", laneMode: "create", modelConfig, permissionConfig }),
    }, rulePin);
    if (answerMentions) {
      try {
        await automations.saveDraft({
          draft: buildLinearAgentRuleDraft({ name: "Linear agent — mentions", trigger: "linear.agent_mentioned", laneMode: "reuse", modelConfig, permissionConfig }),
        }, rulePin);
      } catch (err) {
        // Show the saved delegations rule, so a retry does not add it twice.
        await load();
        throw new Error(`The delegations rule is on, but the mentions rule was not saved: ${plainErrorText(err, `${BRAND.NAME} couldn't save the rule.`)}. Add it in Automations.`);
      }
    }
  }), [answerMentions, effectiveModelId, effort, hasReasoning, load, permissionConfig, route, rulePin, run]);

  const handleRemove = useCallback(async () => {
    const orgName = overview?.status?.orgName ?? "this workspace";
    const confirmed = await confirmDialog({
      title: `Remove the ${BRAND.NAME} agent?`,
      message: `Delegations to ${BRAND.NAME} stop for everyone in ${orgName}. Lanes and chats it started stay in ${BRAND.NAME}.`,
      confirmLabel: "Remove",
      destructive: true,
    });
    if (confirmed) await run("uninstall", () => ctoApi().uninstallLinearAgent(requirePin(pin)));
  }, [overview?.status?.orgName, pin, run]);

  // The last overview outlives a disconnect; while disconnected it says nothing.
  const live = connected ? overview : null;
  const status = live?.status ?? null;
  const installed = status?.installed === true;
  // Linear lets only workspace admins add the agent; unknown (null) keeps Add.
  const needsAdmin = connected && !installed && viewerIsAdmin === false;
  const rules = live?.rules ?? [];
  const otherMembers = status ? status.members.filter((member) => !member.isMe) : [];
  const unreachable = live != null && !live.available;
  const needsAccount = unreachable && /^Sign in to /.test(live.message ?? "");
  // The computer that answered is the one with no account: this one, or the one that has the project.
  const signInHere = isThisMachine || isAdeCloudBinding(pin);
  const checking = connected && loading && !overview;
  const rulesDone = installed && rules.length > 0;

  const badge = !connected ? null
    : checking ? <span className="kit-tag">Checking…</span>
      : rulesDone ? <span className="kit-tag" data-tone="ok">On</span>
        : installed ? rulePin ? <span className="kit-tag" data-tone="warn">Pick a model</span> : <span className="kit-tag">Not on yet</span>
          : status ? <span className="kit-tag">Not added</span> : null;

  return (
    <IntegrationCard
      span="full"
      icon={<Robot size={16} weight="duotone" />}
      title={`${BRAND.NAME} agent`}
      hint={`Your team assigns Linear issues to ${BRAND.NAME}, or mentions @${BRAND.NAME} in a comment. Each one runs on the ${BRAND.NAME} of the person who asked.`}
      badge={badge}
      actions={rulesDone ? (
        <button type="button" className="ade-modern-btn" data-variant="ghost" data-size="sm" onClick={() => navigate("/automations")}>
          Automations
        </button>
      ) : null}
    >
      {error ? (
        <Banner layout="inline" model={{ id: "linear-agent-error", tone: "error", icon: <LinearMark size={14} />, title: error }} />
      ) : null}
      {unreachable ? (
        <Banner
          layout="inline"
          model={{
            id: "linear-agent-unreachable",
            tone: "warning",
            icon: <LinearMark size={14} />,
            title: needsAccount
              ? `Sign in to ${BRAND.NAME}${signInHere ? "" : ` on ${machineName}`} to use the agent`
              : `Can't reach the ${BRAND.NAME} agent service`,
            detail: needsAccount
              ? `Linear sends each issue to a ${BRAND.NAME} account, and that account's computer works on it.`
              : "Nothing is changed. Try again in a moment.",
            actions: needsAccount && signInHere
              ? [{ label: "Sign in", onClick: () => navigate("/account") }]
              : [{ label: "Try again", busy: loading, onClick: () => void load() }],
          }}
        />
      ) : null}
      {status?.me.routedToOtherAccount ? (
        <Banner
          layout="inline"
          model={{
            id: "linear-agent-other-account",
            tone: "warning",
            icon: <LinearMark size={14} />,
            title: `Issues you assign to ${BRAND.NAME} go to another ${BRAND.NAME} account`,
            detail: `Linear sends them to a different ${BRAND.NAME} sign-in. Route them here to run them on this account's computers.`,
            actions: [{
              label: busy === "member" ? "Routing…" : "Route to this account",
              variant: "secondary",
              onClick: () => void run("member", () => ctoApi().registerLinearAgentMember({ replace: true }, requirePin(pin))),
            }],
          }}
        />
      ) : null}

      <ol className="ade-ig-steps" data-across="true">
        <li className="ade-ig-step" data-done={installed ? "true" : undefined} data-waiting={!connected ? "true" : undefined}>
          <span className="ade-ig-step-num" aria-hidden>{installed ? <Check size={11} weight="bold" /> : 1}</span>
          <div className="ade-ig-step-main">
            <div className="ade-ig-step-head">
              <b>Add {BRAND.NAME} to your workspace</b>
              {checking ? <CircleNotch size={12} className="animate-spin" style={{ color: "var(--color-muted-fg)" }} /> : null}
            </div>
            <p className="ade-ig-note">
              {!connected
                ? "Connect Linear first."
                : installed
                  ? `Added to ${status?.orgName ?? "this workspace"}.`
                  : needsAdmin
                    ? `Only an admin of your Linear workspace can add ${BRAND.NAME}, and you are not one. Once an admin adds it from their ${BRAND.NAME}, this step is done for you too.`
                    : canInstall
                      ? `A workspace admin approves it once. After that, teammates only connect Linear in their own ${BRAND.NAME}.`
                      : `A workspace admin approves it once. Linear sends the approval back to a computer, so add it in the desktop app.`}
            </p>
            {installed && status?.installedByMe ? (
              <div className="ade-ig-step-actions">
                <button
                  type="button"
                  className="ade-modern-btn"
                  data-size="sm"
                  disabled={busy === "uninstall"}
                  onClick={() => void handleRemove()}
                >
                  {busy === "uninstall" ? <CircleNotch size={12} className="animate-spin" /> : null}
                  Remove from workspace
                </button>
              </div>
            ) : needsAdmin && status ? (
              <div className="ade-ig-step-actions" style={{ flexDirection: "column", alignItems: "flex-start" }}>
                <button type="button" className="ade-modern-btn" onClick={() => void copyNoteForAdmin(status.orgName ?? "this workspace")}>
                  <Copy size={12} />
                  Copy a note for an admin
                </button>
                {adminNote ? <p className="ade-ig-note" style={{ userSelect: "text" }} data-testid="linear-agent-admin-note">{adminNote}</p> : null}
              </div>
            ) : connected && !installed && status ? (
              <div className="ade-ig-step-actions">
                <button
                  type="button"
                  className="ade-modern-btn"
                  data-tone="primary"
                  disabled={installing || !canInstall}
                  onClick={() => {
                    setError(null);
                    install.start();
                  }}
                >
                  {installing ? <CircleNotch size={12} className="animate-spin" /> : <ArrowSquareOut size={12} />}
                  {installing ? "Waiting for Linear…" : "Add to workspace"}
                </button>
                {installing ? (
                  <button type="button" className="ade-modern-btn" data-variant="ghost" onClick={install.cancel}>
                    Cancel
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </li>

        <li className="ade-ig-step" data-done={rulesDone ? "true" : undefined} data-waiting={!installed ? "true" : undefined}>
          <span className="ade-ig-step-num" aria-hidden>{rulesDone ? <Check size={11} weight="bold" /> : 2}</span>
          <div className="ade-ig-step-main">
            <div className="ade-ig-step-head"><b>Choose the model that works your issues</b></div>
            {!installed ? (
              <p className="ade-ig-note">{BRAND.NAME} won&rsquo;t pick one for you. Each assigned issue gets its own lane.</p>
            ) : rules.length === 0 && !rulePin ? (
              <>
                <p className="ade-ig-note">{BRAND.NAME} works each issue in a copy of the project. {computers.title}.</p>
                <div className="ade-ig-step-actions">
                  {computers.actions.map((action, index) => (
                    <button
                      key={action.label}
                      type="button"
                      className="ade-modern-btn"
                      data-tone={index === 0 ? "primary" : undefined}
                      disabled={action.disabled || action.busy}
                      onClick={action.onClick}
                    >
                      {action.busy ? <CircleNotch size={12} className="animate-spin" /> : action.icon}
                      {action.label}
                    </button>
                  ))}
                </div>
                {computers.error ? <p className="ade-ig-note" data-tone="crit" role="alert">{computers.error}</p> : null}
                {computers.dialog}
              </>
            ) : rules.length === 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 4 }}>
                <div
                  style={{
                    display: "grid",
                    // The model gets its own row: a name like "Claude Opus 5.5"
                    // needs the width, and the card is half the page.
                    gridTemplateColumns: hasReasoning ? "repeat(2, minmax(0, 1fr))" : "minmax(0, 1fr)",
                    gap: 10,
                    alignItems: "start",
                  }}
                >
                  <Field label="Model" wide>
                    <ModelPicker value={effectiveModelId} onChange={(next, selection) => {
                      setModelId(next);
                      setRoute({ credentialId: selection?.credentialId, presetId: selection?.presetId });
                      setEffort(null);
                    }} hidePermissionRail triggerClassName="w-full justify-between" />
                    {notice && <p className="mt-2 text-xs text-muted-fg">{notice}</p>}
                  </Field>
                  {hasReasoning ? (
                    <Field label="Reasoning">
                      <ReasoningEffortPicker modelId={effectiveModelId} reasoningEffort={effort} onChange={setEffort} triggerClassName="w-full justify-between" />
                    </Field>
                  ) : null}
                  <Field label="Permissions">
                    <RulePermissionPicker modelId={effectiveModelId} permissionConfig={permissionConfig} onChange={setPermissionConfig} />
                  </Field>
                </div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                  <label style={{ display: "flex", alignItems: "center", gap: 8, ...TEXT, fontSize: 12 }}>
                    <input type="checkbox" checked={answerMentions} onChange={(event) => setAnswerMentions(event.target.checked)} />
                    Also answer @{BRAND.NAME} mentions
                  </label>
                  <button
                    type="button"
                    className="ade-modern-btn"
                    data-tone="primary"
                    disabled={!effectiveModelId || !descriptor || busy === "rule"}
                    onClick={handleTurnOn}
                  >
                    {busy === "rule" ? <CircleNotch size={12} className="animate-spin" /> : null}
                    Turn on
                  </button>
                </div>
                <p className="ade-ig-note">
                  Adds {answerMentions ? "two rules" : "a rule"} to Automations for this project. If the model isn&rsquo;t available when an issue arrives, Linear says why.
                </p>
              </div>
            ) : (
              <div className="ade-ig-mini-rows">
                {rules.map((rule) => {
                  const kind = rule.triggerTypes.includes("linear.agent_mentioned") && !rule.triggerTypes.includes("linear.agent_delegated") ? "Mentions" : "Assigned issues";
                  const model = rule.modelId ? (getModelById(rule.modelId)?.displayName ?? rule.modelId) : null;
                  return (
                    <div key={rule.id} className="ade-ig-mini-row">
                      <span className="kit-dot" data-state={rule.enabled ? "ok" : undefined} />
                      <span className="ade-ig-mini-stack">
                        <span className="ade-ig-mini-title">{kind}</span>
                        <span className="ade-ig-mini-detail">
                          {model ?? <span className="kit-tag" data-tone="crit">No model</span>} · {laneModeLabel(rule.laneMode)}{rule.enabled ? "" : " · off"}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="ade-modern-btn"
                        data-variant="ghost"
                        data-size="sm"
                        onClick={() => navigate(`/automations?rule=${encodeURIComponent(rule.id)}`)}
                      >
                        Edit
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </li>

        <li className="ade-ig-step" data-waiting={!rulesDone ? "true" : undefined}>
          <span className="ade-ig-step-num" aria-hidden>3</span>
          <div className="ade-ig-step-main">
            <div className="ade-ig-step-head"><b>Assign issues to {BRAND.NAME} in Linear</b></div>
            {installed && status && otherMembers.length > 0 ? (
              // One short line however many teammates use ADE; the names open
              // on demand instead of growing the step.
              <details className="ade-linear-link" data-linear-agent-members="">
                <summary className="ade-ig-note">
                  {otherMembers.length === 1 ? `1 other person uses ${BRAND.NAME}` : `${otherMembers.length} other people use ${BRAND.NAME}`} in this workspace. Their issues run on their own {BRAND.NAME}.{" "}
                  <CaretDown size={11} className="ade-linear-links-caret" aria-label="Show who" />
                </summary>
                <div className="ade-ig-chips">
                  {otherMembers.map((member, index) => (
                    <span key={member.linearUserId || `${member.displayName ?? "someone"}-${index}`} className="kit-tag">{member.displayName ?? "Someone"}</span>
                  ))}
                </div>
              </details>
            ) : (
              <p className="ade-ig-note">
                {installed && status
                  ? `Or write @${BRAND.NAME} in a comment. You're the only one using ${BRAND.NAME} in this workspace so far.`
                  : `Or write @${BRAND.NAME} in a comment. ${BRAND.NAME} replies in Linear as it works.`}
              </p>
            )}
            {installed && status ? (
              <div className="ade-ig-inline-field">
                <span>When someone without {BRAND.NAME} assigns one</span>
                <select
                  className="ade-settings-input"
                  aria-label={`When someone who does not use ${BRAND.NAME} assigns an issue`}
                  style={{ height: 28, width: "auto", minWidth: 190 }}
                  disabled={!status.installedByMe || busy === "settings"}
                  value={status.fallbackMode}
                  title={status.installedByMe ? undefined : "Only the person who added the agent can change this."}
                  onChange={(event) => {
                    const mode = event.target.value === "runner" ? "runner" : "reply";
                    void run("settings", () => ctoApi().updateLinearAgentSettings({ fallbackMode: mode, runner: mode === "runner" ? "self" : null }, requirePin(pin)));
                  }}
                >
                  <option value="reply">Reply that they need {BRAND.NAME}</option>
                  <option value="runner">Run it on my {BRAND.NAME}</option>
                </select>
              </div>
            ) : null}
            {installed && (overview?.activeSessions.length ?? 0) > 0 ? (
              <div className="ade-ig-mini-rows">
                {overview!.activeSessions.slice(0, 5).map((session) => (
                  <button
                    key={session.agentSessionId}
                    type="button"
                    className="ade-ig-mini-row ade-ig-mini-link"
                    onClick={() => navigateToAppTarget({ kind: "chat", sessionId: session.chatSessionId, laneId: session.laneId })}
                  >
                    <span className="ade-ig-mono">{session.issueIdentifier ?? "Issue"}</span>
                    <span className="ade-ig-mini-detail">{relativeTimeCompact(session.startedAt) || "—"}</span>
                    <span className="ade-ig-link">Open chat</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </li>
      </ol>
    </IntegrationCard>
  );
}

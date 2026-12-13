/**
 * Crisp, warm, non-technical question card for `daex apple plan <intent> --ask`
 * (`APPLE_PLAN_CARD_METADATA_KEY`).
 *
 * Always user-only (`isUserOnlyConsentCard`): no agent or parent chat can answer
 * it or write saved preferences / spend consents on the person's behalf.
 */

import { useId, useMemo, useState } from "react";
import {
  Cloud,
  Desktop,
  DeviceMobile,
  Info,
  SpinnerGap,
  X,
} from "@phosphor-icons/react";
import type { PendingInputRequest } from "../../../shared/types";
import {
  APPLE_PLAN_OPTION_QUESTION_ID,
  APPLE_PLAN_REMEMBER_QUESTION_ID,
  APPLE_PLAN_SPEND_CAP_QUESTION_ID,
  type ApplePlanCardMetadata,
  type ApplePlanCardOption,
} from "../../../shared/applePlan";
import { ownQuestionValue } from "../../../shared/pendingInputAnswers";
import { cardAskerFamily, providerDisplayName } from "../../../shared/pendingInputLabels";
import { ProviderLogo } from "../shared/ProviderLogos";
import { CtoAvatar } from "../cto/avatar/CtoAvatar";
import { useCtoLook } from "../cto/ctoLook";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { withChatPin } from "./chatMachinePin";
import { newClientSendId } from "../../../shared/adeCloud/chatQueue";
import { useAgentChatApi, useChatPaneScope } from "./agentChatApi";
import { showToast } from "../app/toast/toastStore";
import { CardError, CardReceipt } from "./composerCardParts";
import "./applePlanCard.css";

function OptionGlyph({ option, size = 15 }: { option: ApplePlanCardOption; size?: number }) {
  if (option.id === "cloud-iphone" || option.id.startsWith("release-cloud")) {
    return <Cloud size={size} weight="duotone" />;
  }
  if (option.id.startsWith("physical-iphone:") || option.id.includes("iphone") || option.id.includes("testflight")) {
    return <DeviceMobile size={size} weight="duotone" />;
  }
  return <Desktop size={size} weight="duotone" />;
}

function friendly(text: string | null | undefined, fallback = ""): string {
  return !text || /\b(?:kind\s*[ab]|argv|slot|planId|Revyl|NoMac)\b|daex apple plan/i.test(text) ? fallback : text;
}

function subtitle(option: ApplePlanCardOption): string {
  const text = friendly(option.subtitle);
  if (text === option.costBadge || /^Runs in the cloud|^Bind this project/i.test(text)) return "";
  if (text.includes("daex proof")) return "Capture screenshots for review";
  if (text.includes("Warm build cache")) return "Ready for a faster build";
  if (text === "Online on your local network") return "Nearby and online";
  return text;
}

function questionFor(card: ApplePlanCardMetadata) {
  return card.question === "Where should I run the iPhone Simulator?"
    ? "Where should I preview your app?"
    : friendly(card.question, "Which option would you like to use?");
}

function RefreshPlan({ card, onDecline, responding }: {
  card: ApplePlanCardMetadata;
  onDecline?: () => void | Promise<boolean>;
  responding?: boolean;
}) {
  const { pin, sessionId } = useChatRuntimeScope();
  const api = useAgentChatApi();
  const [state, setState] = useState<"ready" | "asking" | "sent" | "failed">("ready");
  const refresh = async () => {
    if (!sessionId) return;
    setState("asking");
    try {
      // An expired answer leaves its request open. The host rejects new
      // messages until the decline resolves. A closed receipt skips this.
      if (onDecline && (await onDecline()) !== true) {
        setState("failed");
        return;
      }
      const text = "Please refresh the Apple " + card.intent + " options for this request. Show me the choices before continuing.";
      await withChatPin(pin, (target) => api.send({ sessionId, text, clientSendId: newClientSendId() }, target));
      setState("sent");
    } catch {
      setState("failed");
      // The composer unmounts after a successful decline.
      if (onDecline) showToast({ tone: "error", title: "Couldn’t refresh options", message: "Ask this chat to check availability again." });
    }
  };
  return (
    <div className="ade-apple-plan-recovery" role="status">
      <span>{onDecline ? "These options have expired." : "Request closed"}</span>
      {onDecline && (
        <button type="button" className="ade-apple-plan-secondary-btn"
          disabled={responding || state === "asking"} onClick={() => void onDecline()}>
          Dismiss
        </button>
      )}
      {sessionId ? (
        <button type="button" className="ade-apple-plan-secondary-btn" title="Ask this chat to check availability again"
          disabled={responding || state === "asking" || state === "sent"} onClick={refresh}>
          {state === "sent" ? "Refresh requested" : state === "asking" ? "Requesting…" : "Refresh options"}
        </button>
      ) : <span>Ask your agent to check availability again.</span>}
      {state === "failed" && <span role="alert">Couldn’t request new options. Try again.</span>}
    </div>
  );
}

function RevokeSpend({ option, project }: { option: ApplePlanCardOption; project: boolean }) {
  const { pin, laneId } = useChatRuntimeScope();
  const [state, setState] = useState<"ready" | "busy" | "done" | "failed">("ready");
  const [inherited, setInherited] = useState(false);
  const revokeProject = project || inherited;
  const revoke = async () => {
    setState("busy");
    try {
      if (!pin || (!revokeProject && !laneId)) throw new Error("Missing project");
      const result = await window.ade.iosSimulator.clearSpendConsent?.({
        laneId: revokeProject ? null : laneId,
        resource: option.id.startsWith("cloud-mac:") ? "cloud_mac" : "cloud_iphone",
      }, pin);
      if (result?.cleared && !revokeProject && result.inheritedProjectGrant !== false) {
        setInherited(true);
        setState("ready");
      } else {
        setState(result?.cleared ? "done" : "failed");
      }
    } catch {
      setState("failed");
    }
  };
  return (
    <span className="ade-apple-plan-recovery" role="status">
      {inherited && state !== "done" && (
        <span>Lane permission removed. A project permission can still allow automatic use across lanes.</span>
      )}
      {state === "done" ? (revokeProject ? "Project permission removed" : "Lane permission removed") : (
        <button type="button" className="ade-apple-plan-secondary-btn" disabled={state === "busy"} onClick={revoke}>
          {state === "busy" ? "Revoking…" : revokeProject ? "Revoke project permission" : "Revoke lane permission"}
        </button>
      )}
      {state === "failed" && <span role="alert">Couldn’t revoke permission. Reconnect and try again.</span>}
    </span>
  );
}

/** Splits `"Mac Studio · Free"` -> `"Mac Studio"` so the badge never repeats the suffix. */
function cleanOptionTitle(label: string): string {
  const parts = label.split(/\s+·\s+/);
  return parts[0]?.trim() || "Device";
}

export function ApplePlanComposer({
  request,
  card,
  responding,
  error,
  onAnswer,
  onDecline,
  chatProvider,
}: {
  request: PendingInputRequest;
  card: ApplePlanCardMetadata;
  responding: boolean;
  error: string | null;
  onAnswer: (answers: Record<string, string>) => void;
  onDecline: () => void | Promise<boolean>;
  chatProvider?: string | null;
}) {
  const scoutLook = useCtoLook();
  const scoutName = useChatPaneScope()?.scoutName;
  const askerFamily = cardAskerFamily(request.source, chatProvider);
  const asker = scoutName || providerDisplayName(askerFamily);

  const defaultSelectedId = useMemo(
    () => card.options.find((opt) => opt.recommended)?.id ?? card.options[0]?.id ?? "",
    [card.options],
  );
  const [selectedId, setSelectedId] = useState<string>(defaultSelectedId);
  const radioName = useId();
  const [rememberFree, setRememberFree] = useState(card.canRemember);
  const [allowAutomatic, setAllowAutomatic] = useState(false);
  const [spendCapMinutes, setSpendCapMinutes] = useState<number>(card.defaultSpendCapMinutes);

  const selectedOption = card.options.find((opt) => opt.id === selectedId) ?? card.options[0] ?? null;
  const rememberScopeValue = /project/i.test(card.rememberScopeLabel) ? "project" : "lane";

  const paid = selectedOption?.requiresSpendConsent || selectedOption?.costKind === "credits";
  const recurring = paid && selectedOption?.requiresSpendConsent && card.canRemember;
  const remember = paid ? !!recurring && allowAutomatic : rememberFree;
  const question = questionFor(card);
  const notice = friendly(card.notice);
  const showNotice = notice && notice !== question && !/^(choose |select |pick )/i.test(notice);
  const price = [selectedOption?.costBadge, selectedOption?.subtitle].join(" ");
  const rate = Number(price.match(/([\d.]+)\s*credits?\s*(?:\/|per )\s*min/i)?.[1]);
  if (/plan expired|options have expired|plan_stale/i.test(error ?? "")) return <RefreshPlan card={card} onDecline={onDecline} responding={responding} />;

  const submit = () => {
    if (responding || !selectedOption) return;
    const answers: Record<string, string> = {
      [APPLE_PLAN_OPTION_QUESTION_ID]: selectedOption.id,
      ...(card.canRemember ? { [APPLE_PLAN_REMEMBER_QUESTION_ID]: remember ? rememberScopeValue : "once" } : {}),
      ...(remember && selectedOption.requiresSpendConsent
        ? { [APPLE_PLAN_SPEND_CAP_QUESTION_ID]: String(spendCapMinutes) }
        : {}),
    };
    onAnswer(answers);
  };

  return (
    <div
      className="ade-apple-plan-card"
      data-testid="apple-plan-card"
      role="region"
      aria-label={question}
    >
      <div className="ade-apple-plan-head">
        <span className="ade-apple-plan-asker">
          {scoutName ? (
            <CtoAvatar look={scoutLook} state="idle" size={15} />
          ) : (
            <ProviderLogo family={askerFamily} size={14} />
          )}
          <span className="ade-apple-plan-asker-name">{asker}</span>
        </span>
        <button
          type="button"
          className="ade-apple-plan-close-btn"
          aria-label="Close"
          title="Not now"
          disabled={responding}
          onClick={onDecline}
          data-testid="apple-plan-close"
        >
          <X size={13} weight="bold" />
        </button>
      </div>

      <div className="ade-apple-plan-body">
        <div className="ade-apple-plan-title-row">
          <span className="ade-apple-plan-mark" aria-hidden>
            <DeviceMobile size={15} weight="duotone" />
          </span>
          <div className="ade-apple-plan-title-copy">
            <div className="ade-apple-plan-question">{question}</div>
            {showNotice ? (
              <div className="ade-apple-plan-notice" role="status" data-testid="apple-plan-notice">
                <Info size={13} weight="regular" className="ade-apple-plan-notice-icon" />
                <span>{notice}</span>
              </div>
            ) : null}
          </div>
        </div>

        <div className="ade-apple-plan-options" role="radiogroup" aria-label={question}>
          {card.options.map((opt) => {
            const active = opt.id === selectedOption?.id;
            const title = cleanOptionTitle(opt.label);
            return (
              <label
                key={opt.id}
                className={"ade-apple-plan-option" + (active ? " is-selected" : "")}
                data-testid={"apple-plan-option-" + opt.id}
              >
                <input type="radio" name={radioName} checked={active} disabled={responding}
                  onChange={() => { setSelectedId(opt.id); setAllowAutomatic(false); }} />
                <span className="ade-apple-plan-option-icon" data-cost={opt.costKind} aria-hidden>
                  <OptionGlyph option={opt} size={15} />
                </span>
                <span className="ade-apple-plan-option-text">
                  <span className="ade-apple-plan-option-top">
                    <span className="ade-apple-plan-option-title">{title}</span>
                    <span className="ade-apple-plan-badge" data-cost={opt.costKind}>
                      {friendly(opt.costBadge, opt.costKind === "free" ? "Free" : "Uses credits")}
                    </span>
                    {opt.recommended ? (
                      <span className="ade-apple-plan-rec">Recommended</span>
                    ) : null}
                  </span>
                  {subtitle(opt) ? (
                    <span className="ade-apple-plan-option-sub">{subtitle(opt)}</span>
                  ) : null}
                </span>
              </label>
            );
          })}
        </div>

        {paid && selectedOption && (
          <div className="ade-apple-plan-spend">
            <strong>{selectedOption.id.startsWith("cloud-mac:") ? "Wake this Mac and spend credits while it’s awake." : "Use cloud credits for this request."}</strong>
            {rate > 0 && !selectedOption.costBadge.includes(String(rate)) && <span>{rate} credits per minute</span>}
            {recurring && (
              <label className="ade-apple-plan-remember">
                <input type="checkbox" checked={allowAutomatic} disabled={responding}
                  onChange={(event) => setAllowAutomatic(event.target.checked)} />
                Allow automatic use for 30 days
              </label>
            )}
            {remember && (
              <>
                <label className="ade-apple-plan-cap-picker">
                  Ask again after
                  <select value={spendCapMinutes} disabled={responding}
                    onChange={(event) => setSpendCapMinutes(Number(event.target.value))}>
                    {[15, 30, 60, 120].map((mins) => <option key={mins} value={mins}>{mins} minutes per day</option>)}
                  </select>
                  {rate > 0 && <span>≈ {Number((rate * spendCapMinutes).toFixed(2))} credits</span>}
                </label>
                <span>DAEX checks usage before choosing this option for the {rememberScopeValue}. Running sessions can exceed the threshold. Revoke permission from the chat receipt.</span>
              </>
            )}
          </div>
        )}
        <div className="ade-apple-plan-footer">
          {!paid && card.canRemember && (
            <label className="ade-apple-plan-remember">
              <input type="checkbox" checked={rememberFree} disabled={responding} data-testid="apple-plan-remember"
                onChange={(event) => setRememberFree(event.target.checked)} />
              {friendly(card.rememberScopeLabel, "Remember this choice")}
            </label>
          )}
          <div className="ade-apple-plan-actions">
            <button
              type="button"
              className="ade-apple-plan-secondary-btn"
              disabled={responding}
              onClick={onDecline}
              data-testid="apple-plan-decline"
            >
              Not now
            </button>
            <button
              type="button"
              className="ade-apple-plan-primary-btn"
              disabled={responding || !selectedOption}
              onClick={submit}
              data-testid="apple-plan-confirm"
            >
              {responding ? <SpinnerGap size={13} className="ade-spin" /> : null}
              <span>
                {!selectedOption ? "Continue" : paid && remember ? "Allow and continue"
                  : "Use " + cleanOptionTitle(selectedOption.label) + (paid ? " once" : "")}
              </span>
            </button>
          </div>
        </div>
      </div>

      {error ? (
        <div className="ade-apple-plan-error">
          <CardError id="apple-plan-error" message={friendly(error, "Couldn’t use this option. Try another device.")} />
        </div>
      ) : null}
    </div>
  );
}

export function ApplePlanReceipt({
  card,
  resolution,
  answers,
}: {
  card: ApplePlanCardMetadata;
  resolution: "accepted" | "declined" | "cancelled" | null;
  answers?: Record<string, string | string[]> | undefined;
}) {
  const logo = (
    <span className="ade-apple-plan-receipt-icon" aria-hidden>
      <DeviceMobile size={13} weight="duotone" />
    </span>
  );

  if (resolution === null) {
    return (
      <CardReceipt
        testId="apple-plan-receipt-open"
        logo={logo}
        state="open"
        name={questionFor(card)}
      />
    );
  }

  if (resolution === "cancelled") return <RefreshPlan card={card} />;
  const accepted = resolution === "accepted";
  const rawPicked = ownQuestionValue(answers, APPLE_PLAN_OPTION_QUESTION_ID);
  const pickedId = Array.isArray(rawPicked) ? rawPicked[0] : rawPicked;
  const matched = card.options.find((opt) => opt.id === pickedId);
  const rawRemember = ownQuestionValue(answers, APPLE_PLAN_REMEMBER_QUESTION_ID);
  const rememberVal = Array.isArray(rawRemember) ? rawRemember[0] : rawRemember;
  const remembered = rememberVal === "lane" || rememberVal === "project" || rememberVal === "yes";

  const after = !accepted
    ? (resolution === "declined" ? "not now" : "closed")
    : matched
      ? `${cleanOptionTitle(matched.label)}${remembered ? " · saved" : ""}`
      : "selected";

  return (
    <>
      <CardReceipt
        testId="apple-plan-receipt"
        logo={logo}
        state={accepted ? "done" : "not-done"}
        name="Apple"
        after={after}
      />
      {accepted && remembered && matched?.requiresSpendConsent && (
        <RevokeSpend option={matched} project={rememberVal === "project"} />
      )}
    </>
  );
}

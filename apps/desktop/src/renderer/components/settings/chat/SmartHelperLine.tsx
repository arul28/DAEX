import { useEffect, useState } from "react";
import { BRAND } from "../../../../shared/brand";
import { JEV_GROUP_CONFIG_KEY } from "../../../../shared/jevSettings";
import { openCodeProviderDisplayName } from "../../../../shared/opencodeProviders";
import { captureError } from "../../../../shared/sentry/capture";
import type { AiChatConfig } from "../../../../shared/types";
import type { OpenCodeProviderAuthMethod } from "../../../../shared/types/config";
import type { JevStatus } from "../../../../shared/types/jev";
import { modifierChordLabel } from "../../../lib/platform";
import { plainErrorText } from "../../../lib/plainError";
import { showToast } from "../../app/toast/toastStore";
import { OAuthConnectModal } from "../OAuthConnectModal";
import { ModernRow, ModernRows, SettingsMoreRow, SettingsSelect } from "../primitives";
import { ChatToggleRow, chatFlag, useChatConfig } from "./chatConfig";

type HintMode = NonNullable<AiChatConfig["modelHintMode"]>;

const HINT_OPTIONS: ReadonlyArray<{ value: HintMode; label: string }> = [
  { value: "model_and_effort", label: "Model and effort" },
  { value: "effort_only", label: "Effort only" },
  { value: "off", label: "Off" },
];

/** The helper's sign-in is OpenCode Zen's: the `opencode` provider in OpenCode. */
const ZEN_PROVIDER_ID = "opencode";
/** The service reads the sign-in store at most once a minute, so a new sign-in shows only after this. */
const STATUS_SETTLE_MS = 61_000;

const SMART_IDS = [
  "chat.smart-decisions", "chat.smart-chat-status", "chat.smart-plain-terminals", "chat.smart-settle-nudge",
  "chat.model-hint", "chat.smart-palette", "chat.smart-lane-emoji", "chat.jev-zen-credit",
] as const;

/**
 * "Smart helper": the small Jev model that answers quick questions for DAEX,
 * for example whether a reply asked you something. One switch for all of it,
 * then one per job (`shared/jevSettings.ts`).
 *
 * It needs no sign-in: OpenCode's free allowance answers first and the DAEX
 * bonus after it. An OpenCode Zen sign-in only adds a step between them, the
 * person's own Zen balance.
 */
export function SmartHelperLine() {
  const config = useChatConfig();
  const on = chatFlag(config.effective, "smartDecisionsEnabled", true);
  const jobs = [
    chatFlag(config.effective, JEV_GROUP_CONFIG_KEY.chatStatus, true),
    chatFlag(config.effective, JEV_GROUP_CONFIG_KEY.settleNudge, true),
    chatFlag(config.effective, JEV_GROUP_CONFIG_KEY.palette, true),
    chatFlag(config.effective, JEV_GROUP_CONFIG_KEY.laneEmoji, true),
    (config.effective.modelHintMode ?? "model_and_effort") !== "off",
  ];
  const count = jobs.filter(Boolean).length;
  const off = on ? null : "Turn on Smart helper first.";
  const value = config.status === "ready" ? (on ? `On, ${count} of ${jobs.length} jobs` : "Off") : null;
  return (
    <SettingsMoreRow title="Smart helper" value={value} entryIds={SMART_IDS}>
      <ModernRows>
        <ChatToggleRow
          anchor="smart-decisions"
          title="Use Smart helper"
          hint={`A small, free model that answers quick questions for ${BRAND.NAME}, like "did this reply ask you something?". Off, simple rules decide.`}
          configKey="smartDecisionsEnabled"
          defaultOn
        />
        <ChatToggleRow
          anchor="smart-chat-status"
          title="Tell when a chat waits on you"
          hint="Reads a chat's last reply, and what an agent's terminal shows."
          configKey={JEV_GROUP_CONFIG_KEY.chatStatus}
          defaultOn
          disabledWhy={off}
        />
        <ChatToggleRow
          anchor="smart-plain-terminals"
          title="Check plain terminals too"
          hint="Such as an install script that asks [y/N]. Sends at most 4 KB of the last screen, with secrets removed."
          configKey="smartPlainTerminalsEnabled"
          defaultOn
          disabledWhy={off ?? (jobs[0] ? null : "Turn on “Tell when a chat waits on you” first.")}
        />
        <ChatToggleRow
          anchor="smart-settle-nudge"
          title="Suggest settling finished chats"
          hint="When a chat is quiet for 3 hours and its last turn reads as done."
          configKey={JEV_GROUP_CONFIG_KEY.settleNudge}
          defaultOn
          disabledWhy={off}
        />
        <ModernRow
          anchor="model-hint"
          title="Suggest a model for a new chat"
          hint={config.why ?? off ?? "From what you picked for similar chats. It never moves you to a weaker model."}
          control={(
            <SettingsSelect
              ariaLabel="Suggest a model for a new chat"
              value={config.effective.modelHintMode ?? "model_and_effort"}
              options={HINT_OPTIONS}
              disabled={config.status !== "ready" || !on}
              onChange={(modelHintMode) => void config.save({ modelHintMode })}
            />
          )}
        />
        <ChatToggleRow
          anchor="smart-palette"
          title={`Suggest a command in ${modifierChordLabel("K")}`}
          hint="Puts the one that fits what you type at the top."
          configKey={JEV_GROUP_CONFIG_KEY.palette}
          defaultOn
          disabledWhy={off}
        />
        <ChatToggleRow
          anchor="smart-lane-emoji"
          title="Pick an emoji for a new lane"
          hint="From the lane's name."
          configKey={JEV_GROUP_CONFIG_KEY.laneEmoji}
          defaultOn
          disabledWhy={off}
        />
        <ZenCreditRow off={off} />
      </ModernRows>
    </SettingsMoreRow>
  );
}

/** The person's own Zen balance: a switch once signed in, else the sign-in. */
function ZenCreditRow({ off }: { off: string | null }) {
  const { pin, status: configStatus } = useChatConfig();
  const pinKey = pin?.key ?? null;
  const [zen, setZen] = useState<JevStatus["zen"] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [methods, setMethods] = useState<OpenCodeProviderAuthMethod[] | null>(null);
  const [opening, setOpening] = useState(false);
  // After a sign-in the row already shows as signed in; a read, once the
  // service's cache has expired, confirms it (or puts the sign-in back).
  const [settling, setSettling] = useState(false);

  useEffect(() => {
    if (!pin) return;
    let cancelled = false;
    setFailed(false);
    void window.ade.ai.jevStatus(pin).then(
      (jev) => { if (!cancelled) setZen(jev?.zen ?? null); },
      (error) => {
        if (cancelled) return;
        captureError(error, { tags: { feature: "settings", action: "jev_status" }, fingerprint: ["settings", "jev_status"], handled: true });
        setFailed(true);
      },
    );
    return () => { cancelled = true; };
    // Keyed on the machine, not the pin object: a rebuilt pin is the same machine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinKey, attempt]);

  useEffect(() => {
    if (!settling) return;
    const timer = window.setTimeout(() => {
      setSettling(false);
      setAttempt((count) => count + 1);
    }, STATUS_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [settling]);

  if (zen === "signed_in") {
    return (
      <ChatToggleRow
        anchor="jev-zen-credit"
        title="Use my OpenCode Zen credit"
        hint={`When the free allowance is out, before ${BRAND.NAME}'s bonus. Well under a cent a day.`}
        configKey="jevZenCreditEnabled"
        localOnly
        disabledWhy={off}
      />
    );
  }

  const openSignIn = async () => {
    setOpening(true);
    try {
      const result = await window.ade.ai.opencodeAuthMethods(pin);
      const found = result.methods?.[ZEN_PROVIDER_ID] ?? [];
      if (!found.some((method) => method.type === "oauth")) {
        throw new Error("OpenCode did not offer a Zen sign-in. Try it from Providers, under OpenCode.");
      }
      setMethods(found);
    } catch (error) {
      showToast({
        title: "Couldn't start the OpenCode sign-in",
        message: plainErrorText(error, `${BRAND.NAME} couldn't start the sign-in.`),
        tone: "error",
      });
    } finally {
      setOpening(false);
    }
  };

  return (
    <>
      <ModernRow
        anchor="jev-zen-credit"
        title="Use my OpenCode Zen credit"
        hint={failed ? "Couldn't check your OpenCode sign-in."
          : zen === "token_expired" ? "Your OpenCode Zen sign-in expired."
            : `Optional. Spends your own balance when the free allowance is out, before ${BRAND.NAME}'s bonus.`}
        control={failed ? (
          <button type="button" className="ade-modern-btn" onClick={() => setAttempt((count) => count + 1)}>Try again</button>
        ) : (
          <button type="button" className="ade-modern-btn" disabled={opening || configStatus !== "ready"} onClick={() => void openSignIn()}>
            {opening ? "Opening…" : "Sign in to OpenCode"}
          </button>
        )}
      />
      {methods ? (
        <OAuthConnectModal
          providerId={ZEN_PROVIDER_ID}
          providerName={openCodeProviderDisplayName(ZEN_PROVIDER_ID, "OpenCode Zen")}
          methods={methods}
          onClose={() => setMethods(null)}
          onConnected={() => {
            setMethods(null);
            setZen("signed_in");
            setSettling(true);
          }}
        />
      ) : null}
    </>
  );
}

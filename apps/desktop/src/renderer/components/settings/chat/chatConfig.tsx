import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { AiChatConfig, OpenProjectBinding } from "../../../../shared/types";
import { captureError } from "../../../../shared/sentry/capture";
import { BRAND } from "../../../../shared/brand";
import { plainErrorText } from "../../../lib/plainError";
import { noteProjectConfigSaved } from "../../../lib/projectConfigCache";
import { isWebClientMode } from "../../../lib/webClientMode";
import { useStableBinding } from "../../../state/laneMachineRouting";
import { requirePin } from "../../../state/repositoryScope";
import { showToast } from "../../app/toast/toastStore";
import { SettingsToggle, ModernRow } from "../primitives";

/**
 * The `ai.chat` settings of one copy of the open project, read once for the
 * whole Chat page. Most follow the account; DAEX reads and saves them through
 * a project, so with none reachable the page keeps showing the settings and
 * says what they need.
 */
type ChatConfigState = {
  /** The copy every read and write goes through. Null when there is none to reach. */
  pin: OpenProjectBinding | null;
  status: "loading" | "ready" | "failed" | "unreachable";
  /** What to say instead of a hint when the setting can't be changed now. */
  why: string | null;
  effective: AiChatConfig;
  /** This copy's own `local.yaml`, for a setting the service reads only there. */
  local: AiChatConfig;
  save: (patch: Partial<AiChatConfig>) => Promise<void>;
  /** Reads again, after an answer that changed a value somewhere else. */
  reload: () => void;
};

const NOTHING: AiChatConfig = {};
const ChatConfigContext = createContext<ChatConfigState | null>(null);

/** False in the hosted client, which can't write a computer's project settings. */
export const chatConfigOnThisClient = (): boolean => !isWebClientMode();

export function ChatConfigProvider({ pin, unreachable, children }: {
  pin: OpenProjectBinding | null;
  /** Why there is no copy to read, in a sentence. */
  unreachable: string;
  children: ReactNode;
}) {
  const [status, setStatus] = useState<ChatConfigState["status"]>("loading");
  const [values, setValues] = useState({ effective: NOTHING, local: NOTHING });
  const [attempt, setAttempt] = useState(0);
  // A rebuilt pin is the same copy: held by its key.
  const copy = useStableBinding(pin);

  useEffect(() => {
    if (!chatConfigOnThisClient() || !copy) return;
    let cancelled = false;
    void Promise.resolve()
      .then(() => window.ade.projectConfig.get(requirePin(copy)))
      .then((snapshot) => {
        if (cancelled) return;
        setValues({ effective: snapshot.effective.ai?.chat ?? NOTHING, local: snapshot.local.ai?.chat ?? NOTHING });
        setStatus("ready");
      })
      .catch((error) => {
        if (cancelled) return;
        captureError(error, {
          tags: { feature: "settings", action: "chat_config_load" },
          fingerprint: ["settings", "chat_config_load"],
          handled: true,
        });
        setStatus("failed");
      });
    return () => { cancelled = true; };
  }, [copy, attempt]);

  const save = useCallback(async (patch: Partial<AiChatConfig>) => {
    const keys = Object.keys(patch) as (keyof AiChatConfig)[];
    const before = values;
    setValues((now) => ({ effective: { ...now.effective, ...patch }, local: { ...now.local, ...patch } }));
    try {
      await window.ade.ai.updateConfig({ chat: patch }, copy);
      noteProjectConfigSaved();
    } catch (error) {
      // Put back only what this save changed: another one may have finished meanwhile.
      const undo = (now: AiChatConfig, was: AiChatConfig): AiChatConfig => ({ ...now, ...Object.fromEntries(keys.map((key) => [key, was[key]])) });
      setValues((now) => ({ effective: undo(now.effective, before.effective), local: undo(now.local, before.local) }));
      showToast({
        title: "Couldn't save the setting",
        message: plainErrorText(error, `${BRAND.NAME} couldn't save the setting.`),
        tone: "error",
      });
    }
  }, [copy, values]);

  const reach = copy ? status : "unreachable";
  const state = useMemo<ChatConfigState>(() => ({
    pin: copy,
    status: reach,
    why: reach === "unreachable" ? unreachable : reach === "failed" ? "Couldn't read this setting." : null,
    ...values,
    save,
    reload: () => setAttempt((count) => count + 1),
  }), [copy, reach, save, unreachable, values]);
  return <ChatConfigContext.Provider value={state}>{children}</ChatConfigContext.Provider>;
}

export function useChatConfig(): ChatConfigState {
  const state = useContext(ChatConfigContext);
  if (!state) throw new Error("useChatConfig needs a ChatConfigProvider");
  return state;
}

type BooleanChatKey = {
  [K in keyof AiChatConfig]-?: NonNullable<AiChatConfig[K]> extends boolean ? K : never;
}[keyof AiChatConfig];

/** On unless set to false (`defaultOn`), else off unless set to true. */
export function chatFlag(config: AiChatConfig, key: BooleanChatKey, defaultOn: boolean): boolean {
  return defaultOn ? config[key] !== false : config[key] === true;
}

/** One on/off `ai.chat` setting as a row. */
export function ChatToggleRow({ anchor, title, hint, configKey, defaultOn = false, localOnly = false, disabledWhy }: {
  anchor: string;
  title: string;
  hint: string;
  configKey: BooleanChatKey;
  defaultOn?: boolean;
  localOnly?: boolean;
  /** Why it can't be changed while another setting is off. */
  disabledWhy?: string | null;
}) {
  const config = useChatConfig();
  const why = config.why ?? disabledWhy ?? null;
  return (
    <ModernRow
      anchor={anchor}
      title={title}
      hint={why ?? hint}
      control={(
        <SettingsToggle
          label={title}
          checked={chatFlag(localOnly ? config.local : config.effective, configKey, defaultOn)}
          disabled={config.status !== "ready" || why != null}
          onChange={(value) => void config.save({ [configKey]: value })}
        />
      )}
    />
  );
}

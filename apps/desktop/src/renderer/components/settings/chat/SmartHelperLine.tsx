import { BRAND } from "../../../../shared/brand";
import { JEV_GROUP_CONFIG_KEY } from "../../../../shared/jevSettings";
import type { AiChatConfig } from "../../../../shared/types";
import { modifierChordLabel } from "../../../lib/platform";
import { ModernRow, ModernRows, SettingsMoreRow, SettingsSelect } from "../primitives";
import { ChatToggleRow, chatFlag, useChatConfig } from "./chatConfig";

type HintMode = NonNullable<AiChatConfig["modelHintMode"]>;

const HINT_OPTIONS: ReadonlyArray<{ value: HintMode; label: string }> = [
  { value: "model_and_effort", label: "Model and effort" },
  { value: "effort_only", label: "Effort only" },
  { value: "off", label: "Off" },
];

const SMART_IDS = [
  "chat.smart-decisions", "chat.smart-chat-status", "chat.smart-plain-terminals", "chat.smart-settle-nudge",
  "chat.model-hint", "chat.smart-palette", "chat.smart-lane-emoji",
] as const;

/**
 * "Smart helper": the small model that answers quick questions for DAEX,
 * for example whether a reply asked you something. One switch for all of it,
 * then one per job (`shared/jevSettings.ts`).
 *
 * It needs no key and never spends the person's own balance, so the page names
 * what it does and not the model or who pays for it.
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
      </ModernRows>
    </SettingsMoreRow>
  );
}

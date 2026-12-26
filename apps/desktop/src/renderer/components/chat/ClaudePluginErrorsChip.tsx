import { useState } from "react";
import { PuzzlePiece } from "@phosphor-icons/react";

import type { ClaudePluginLoadError } from "../../../shared/claudeAgentSdkFields";
import type { OpenProjectBinding } from "../../../shared/types";
import { chipHideKey, useBannerDismissals } from "../../lib/bannerDismiss";
import { navigateToAppTarget } from "../../lib/openExternal";
import { NoticeButton, StatusChip } from "../ui/notice";
import { chatSettingsMachineId } from "./chatDeeplinks";

/** `deploy-tools@acme` as its name and the marketplace it came from. */
function pluginParts(plugin: string): { name: string; from: string | null } {
  const at = plugin.lastIndexOf("@");
  return at > 0 ? { name: plugin.slice(0, at), from: plugin.slice(at + 1) || null } : { name: plugin, from: null };
}

/**
 * "Plugin deploy-tools didn't load · Details" in the composer's status row:
 * the plugins this chat's Claude left out (`claudePluginErrors`), with Claude's
 * own reason for each. A plugin is the computer's, not the chat's, so hiding a
 * failure hides it in every chat on that computer until the reason changes.
 */
export function ClaudePluginErrorsChip({ errors, runtimePin }: {
  errors: readonly ClaudePluginLoadError[];
  /** The chat's machine; null for the tab's own. */
  runtimePin: OpenProjectBinding | null;
}) {
  const [open, setOpen] = useState(false);
  const hidden = useBannerDismissals();
  const machineId = chatSettingsMachineId({ pin: runtimePin });
  const keyOf = (error: ClaudePluginLoadError) => chipHideKey("claude-plugin", machineId, error.plugin, error.reason);
  const shown = errors.filter((error) => !hidden.isDismissed(keyOf(error), ""));
  if (!shown.length) return null;
  const title = shown.length === 1
    ? `Plugin ${pluginParts(shown[0]!.plugin).name} didn't load`
    : `${shown.length} plugins didn't load`;
  return (
    <StatusChip
      tone="warning"
      icon={<PuzzlePiece size={10} weight="bold" />}
      label={shown.length === 1 ? (
        <>
          {"Plugin "}
          {/* A long name is cut, so the X stays in the chip; Details has it in full. */}
          <span className="inline-block max-w-[18ch] truncate align-bottom">{pluginParts(shown[0]!.plugin).name}</span>
          {" didn't load"}
        </>
      ) : title}
      actions={[{
        label: "Details",
        testId: "chat-plugin-errors-details",
        popover: {
          open,
          onOpenChange: setOpen,
          width: 340,
          children: (
            <>
              <span className="text-[12px] font-semibold leading-snug text-fg">{title}</span>
              <ul className="m-0 flex max-h-56 list-none flex-col gap-2 overflow-auto p-0">
                {shown.map((error) => {
                  const { name, from } = pluginParts(error.plugin);
                  return (
                    <li key={error.plugin} className="rounded-md bg-fg/[0.04] px-2 py-1.5 text-[11px] leading-relaxed select-text">
                      <div className="break-words font-medium text-fg/85">
                        {name}
                        {from ? <span className="font-normal text-fg/45">{` from ${from}`}</span> : null}
                      </div>
                      <div className="whitespace-pre-line break-words text-fg/65">{error.reason}</div>
                    </li>
                  );
                })}
              </ul>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-fg/50">{`Once fixed, new chats load ${shown.length === 1 ? "it" : "them"}.`}</span>
                <NoticeButton
                  action={{
                    label: "Open Claude settings",
                    onClick: () => {
                      setOpen(false);
                      navigateToAppTarget({ kind: "settings", entryId: "agents.provider.claude", machineId });
                    },
                  }}
                  tone="warning"
                />
              </div>
            </>
          ),
        },
      }]}
      onDismiss={() => shown.forEach((error) => hidden.dismiss(keyOf(error), ""))}
      testId="chat-plugin-errors-chip"
    />
  );
}

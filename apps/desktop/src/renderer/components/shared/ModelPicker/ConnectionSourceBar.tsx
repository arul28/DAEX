import { useStreamerMode } from "../../../lib/streamerMode";
import { memo } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { CaretDown, Check, Prohibit, TerminalWindow } from "@phosphor-icons/react";
import { cn } from "../../ui/cn";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "../../ui/paneMenuTokens";
import { Z_LAYERS } from "../../ui/zLayers";
import { Banner } from "../../ui/notice/Banner";
import type { PickerBlock, PickerConnection, PickerSource } from "./pickerConnections";

function ConnectionText({ entry }: { entry: PickerConnection }) {
  const privateMode = useStreamerMode();
  return (
    <span className="flex min-w-0 items-center gap-1" title={entry.label}>
      <span className="truncate">{entry.label}</span>
      {entry.detail && !privateMode && <span data-streamer-private="" className="max-w-20 shrink-0 truncate">· {entry.detail}</span>}
    </span>
  );
}

/**
 * Under the source tabs: which account or key the rows below use, and who
 * bills for it. One entry is plain text; more than one is a menu. A choice here
 * changes the list only, and an entry that cannot run stays in the menu with
 * its reason.
 */
export const ConnectionSelector = memo(function ConnectionSelector({
  source,
  chosen,
  onChoose,
}: {
  source: PickerSource;
  chosen: PickerConnection | null;
  onChoose: (connection: PickerConnection) => void;
}) {
  if (!chosen) return null;
  const { connections } = source;
  const noun = chosen.kind === "account" ? "account" : "key";
  const multiple = connections.length > 1 || (connections.length === 1 && connections[0]?.id !== chosen.id);
  // One sign-in needs no line: the tab already names it.
  if (!multiple && (chosen.kind === "account" || (chosen.kind === "key" && chosen.blocked))) return null;
  return (
    <div data-model-picker-connection="true" className="flex shrink-0 items-center gap-2 px-3 pb-1.5 text-[10.5px] leading-tight">
      {multiple ? (
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger
            aria-label={`Choose ${noun} for ${source.label} (current: ${chosen.label})`}
            // The list behind owns the arrow keys; here they open the menu.
            onKeyDown={(event) => event.stopPropagation()}
            className="inline-flex h-6 min-w-0 max-w-[60%] shrink-0 items-center gap-1.5 rounded-md border border-fg/[0.08] bg-fg/[0.03] px-2 font-medium text-fg/85 outline-none transition-colors hover:bg-fg/[0.06] focus-visible:ring-1 focus-visible:ring-fg/40 data-[state=open]:bg-fg/[0.08]"
          >
            <ConnectionText entry={chosen} />
            <CaretDown size={9} weight="bold" className="shrink-0 text-muted-fg/60" aria-hidden />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              align="start"
              sideOffset={4}
              collisionPadding={8}
              className={MENU_CONTENT_CLASS}
              style={{
                zIndex: Z_LAYERS.contextMenu,
                maxHeight: "min(320px, calc(var(--radix-dropdown-menu-content-available-height) / var(--ade-web-zoom-factor, 1)))",
                maxWidth: "min(280px, calc(var(--radix-dropdown-menu-content-available-width) / var(--ade-web-zoom-factor, 1)))",
              }}
              // React bubbles these to the picker, which would move its list.
              onKeyDown={(event) => event.stopPropagation()}
            >
              <DropdownMenu.RadioGroup
                value={chosen.id}
                onValueChange={(id) => {
                  const next = connections.find((entry) => entry.id === id);
                  if (next) onChoose(next);
                }}
              >
                {connections.map((entry) => (
                  <DropdownMenu.RadioItem
                    key={entry.id}
                    value={entry.id}
                    textValue={entry.label}
                    data-blocked={entry.blocked ? "true" : undefined}
                    className={cn(MENU_ITEM_CLASS, "items-start")}
                  >
                    <span className={cn("min-w-0 flex-1", entry.blocked && "opacity-60")}>
                      <ConnectionText entry={entry} />
                      {entry.blocked || entry.needsSignIn ? (
                        <span className="block text-[10.5px] leading-snug text-muted-fg">
                          {entry.blocked?.reason ?? "Not signed in"}
                        </span>
                      ) : null}
                    </span>
                    <DropdownMenu.ItemIndicator className="mt-0.5 shrink-0">
                      <Check size={11} weight="bold" aria-hidden />
                    </DropdownMenu.ItemIndicator>
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      ) : (
        <span className="min-w-0 max-w-[60%] font-medium text-fg/85"><ConnectionText entry={chosen} /></span>
      )}
      {chosen.kind === "account" || chosen.blocked ? null : (
        <span className="min-w-0 truncate text-fg/75">Billed to this key</span>
      )}
    </div>
  );
});

/** Why nothing here can start a chat, with the one button that fixes it. */
export function ConnectionBlockNotice({
  block,
  onFix,
  alternative,
}: {
  block: PickerBlock;
  onFix?: () => void;
  /** Another source that works. It opens that tab; it picks nothing. */
  alternative?: { label: string; onShow: () => void } | null;
}) {
  const actions = [
    ...(alternative ? [{ label: `Show ${alternative.label}`, onClick: alternative.onShow }] : []),
    ...(block.actionLabel && onFix ? [{ label: block.actionLabel, onClick: onFix }] : []),
  ];
  return (
    <div role="status" data-model-picker-block={block.kind} className="mx-2.5 mb-2 shrink-0">
      <Banner
        layout="inline"
        model={{
          id: `model-picker-block-${block.kind}`,
          tone: block.kind === "rejected" ? "warning" : "neutral",
          report: false,
          icon: block.kind === "mode" ? <TerminalWindow size={14} aria-hidden /> : <Prohibit size={14} aria-hidden />,
          busy: block.kind === "checking" && !block.actionLabel,
          title: block.reason,
          actions: actions.length > 0 ? actions : undefined,
        }}
      />
    </div>
  );
}

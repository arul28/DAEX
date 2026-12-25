import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { Chats, Code } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { DEFAULT_LEAD_DRAFT_AVATAR } from "../../../shared/lead";
import { selectActiveProjectStateKey, useAppStore, type WorkDraftKind, type WorkProjectViewState } from "../../state/appStore";
import { noteNewDraftRequested } from "../../lib/draftLaunchJobs";
import { SceneFrost } from "../../scene/SceneFrost";
import { LeadAvatar } from "../leads/LeadAvatar";
import { setLeadDraftMode, useLeadDraftAvatar } from "../leads/leadDraft";
import { cn } from "../ui/cn";
import { SmartTooltip } from "../ui/SmartTooltip";
import { pressActivation } from "../../lib/pressActivation";
import { slideStartModeThumb } from "./startModeThumb";

/** What a new draft starts. A Lead is a chat draft with Lead mode on (`setLeadDraftMode`). */
export type StartDraftMode = WorkDraftKind | "lead";
export type StartMode = StartDraftMode | "scout";

/** Switches from a scout or scout-setup view back to a clean Chat, CLI or Lead draft on `/work`. */
export function openWorkDraftFromScout(
  scopeKey: string,
  kind: StartDraftMode,
  setWorkViewState: (key: string, updater: (prev: WorkProjectViewState) => WorkProjectViewState) => void,
  navigate: (to: string) => void,
): void {
  noteNewDraftRequested(scopeKey);
  setLeadDraftMode(scopeKey, kind === "lead");
  setWorkViewState(scopeKey, (prev) => ({
    ...prev,
    draftKind: kind === "lead" ? "chat" : kind,
    activeItemId: null,
    selectedItemId: null,
    workSidebarOpen: false,
    workViewMode: "list",
    workFocusGrid: false,
  }));
  navigate("/work");
}

/** The Lead pill's face: the avatar that fits what the person types. Only this renders as they type. */
function LeadPillAvatar({ scopeKey }: { scopeKey: string | null }) {
  const match = useLeadDraftAvatar(scopeKey);
  const avatar = useMemo(
    () => (match ? { ...match, material: "flat" as const } : DEFAULT_LEAD_DRAFT_AVATAR),
    [match],
  );
  return <LeadAvatar avatar={avatar} size={20} />;
}

/**
 * What the new-chat page starts: a chat, a CLI, or a Lead. The scout's pages
 * show it too, with nothing picked: a pick there goes back to a new draft.
 */
export function StartModeSwitch({
  mode,
  visible,
  onPickDraft,
}: {
  mode: StartMode;
  visible: boolean;
  onPickDraft: (kind: StartDraftMode) => void;
}) {
  const scopeKey = useAppStore(selectActiveProjectStateKey);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const thumbFromRef = useRef<DOMRect | null>(null);
  useLayoutEffect(() => {
    slideStartModeThumb(pillRef.current, thumbFromRef.current);
    thumbFromRef.current = null;
  }, [mode]);

  const option = (kind: StartDraftMode, label: string, description: string, icon: ReactNode) => {
    const active = mode === kind;
    return (
      <SmartTooltip
        key={kind}
        forceEnabled={visible ? undefined : false}
        content={{ label, description, effect: active ? "This start mode is selected." : undefined }}
        wrapperClassName="shrink-0"
      >
        <button
          type="button"
          aria-pressed={active}
          className={cn(
            "relative inline-flex min-w-0 min-h-[36px] cursor-pointer items-center gap-2 rounded-full border-0 bg-transparent px-4 py-2 text-[12px] font-medium transition-colors",
            active ? "text-fg" : "text-muted-fg",
          )}
          {...pressActivation(() => {
            if (active) return;
            thumbFromRef.current = pillRef.current?.querySelector("[data-start-thumb]")?.getBoundingClientRect() ?? null;
            onPickDraft(kind);
          })}
        >
          {active ? <span aria-hidden data-start-thumb="" className="ade-work-tab-active absolute inset-0 rounded-full" /> : null}
          <span className="relative inline-flex shrink-0">{icon}</span>
          <span className="relative">{label}</span>
        </button>
      </SmartTooltip>
    );
  };

  return (
    <div ref={pillRef} className="ade-liquid-glass-pill inline-flex min-w-0 max-w-full items-center gap-1 rounded-full p-1" data-onboarding-anchor="draft-mode-switch">
      {/* Over the scene picture: frosted without a live blur. The scout's page has no picture. */}
      {mode === "scout" ? null : <SceneFrost />}
      {option("chat", "Chat", `Compose a new ${BRAND.NAME} chat in this lane.`, <Chats size={14} className="shrink-0 opacity-80" />)}
      {option("cli", "CLI", "Start a tracked agent CLI session.", <Code size={14} className="shrink-0 opacity-80" />)}
      {option("lead", "Lead", "Start a chat that plans the work and manages other chats for you.", <LeadPillAvatar scopeKey={scopeKey} />)}
    </div>
  );
}

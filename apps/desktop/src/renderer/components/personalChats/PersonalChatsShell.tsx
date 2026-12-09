import React from "react";
import { SidebarSimple } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { useProjectSidebarOverlayActive, useProjectSidebarSlotTarget } from "../app/projectSidebar/ProjectSidebarSlot";
import { ChatSceneBackdrop } from "./ChatSceneBackdrop";
import { cn } from "../ui/cn";
import { PERSONAL_RAIL_DRAWER_CLASS } from "./ProjectlessSidebar";

/**
 * The Scouts tab's frame: the rail (or, while Scout Settings is open, its
 * rail through the overlay slot), the context menu and the content pane. At
 * phone width the rail is a drawer behind the top-left button.
 */
export function PersonalChatsShell({
  paneTargetKey,
  mobileListOpen,
  onOpenMobileList,
  onCloseMobileList,
  sidebar,
  contextMenu,
  content,
  fallbackMain,
}: {
  paneTargetKey: string;
  mobileListOpen: boolean;
  onOpenMobileList: () => void;
  onCloseMobileList: () => void;
  sidebar: React.ReactNode;
  contextMenu: React.ReactNode;
  content: React.ReactNode | null;
  fallbackMain: React.ReactNode;
}) {
  const setSlotTarget = useProjectSidebarSlotTarget();
  // Scout Settings takes the rail's place through the overlay slot.
  const sidebarOverridden = useProjectSidebarOverlayActive();
  return (
    <div className="ade-chat-scene relative flex h-full min-h-0 text-fg" data-testid="personal-chats-page" data-target={paneTargetKey}>
      <ChatSceneBackdrop />
      {/* Keep the rail mounted while hidden so search & scroll survive Scout Settings. */}
      <div className={cn("flex min-h-0 shrink-0", sidebarOverridden && "hidden")}>
        {sidebar}
      </div>
      {sidebarOverridden && mobileListOpen ? (
        <button
          type="button"
          className="hidden max-md:absolute max-md:inset-0 max-md:z-30 max-md:block max-md:bg-black/45"
          aria-label="Close navigation"
          tabIndex={-1}
          onClick={onCloseMobileList}
        />
      ) : null}
      <aside
        ref={setSlotTarget}
        hidden={!sidebarOverridden}
        data-testid="personal-sidebar-override"
        className={cn(
          "relative flex h-full min-h-0 w-[232px] shrink-0 flex-col border-r bg-[var(--shell-sidebar-bg)]",
          PERSONAL_RAIL_DRAWER_CLASS,
          "max-md:w-[min(86vw,296px)] max-md:bg-bg",
          !mobileListOpen && "max-md:hidden",
        )}
        style={{
          borderColor: "var(--shell-sidebar-border)",
        }}
      />
      {contextMenu}
      {content ? (
        <main className="ade-chat-scene-plane relative flex min-w-0 flex-1 flex-col" data-testid="bots-content">
          <button
            type="button"
            className="ade-bots-content-list-btn hidden max-md:flex"
            onClick={onOpenMobileList}
            aria-label={sidebarOverridden ? "Show settings sections" : `Show ${BRAND.BOTS_TAB_LABEL.toLowerCase()} and chats`}
            title={sidebarOverridden ? "Show settings sections" : `Show ${BRAND.BOTS_TAB_LABEL.toLowerCase()} and chats`}
          >
            <SidebarSimple size={15} />
          </button>
          {content}
        </main>
      ) : fallbackMain}
    </div>
  );
}

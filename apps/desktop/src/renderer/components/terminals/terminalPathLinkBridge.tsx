import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { useNavigate } from "react-router-dom";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { isMachineScopePin } from "../../../shared/machineScope";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { useLatestCallback } from "../../lib/stableIdentity";
import { useWorkspacePathOpener, type ChatWorkspacePathOpener } from "../chat/chatWorkspacePaths";
import { useTerminalLinkOpener } from "../chat/useChatLinkOpener";
import type { TerminalPathLinkContext, TerminalWebLinkOpener } from "./terminalPathLinks";
import { requireChatPin } from "../chat/chatMachinePin";

export type TerminalPathLinkHandle = {
  openWorkspacePath: ChatWorkspacePathOpener;
  ensureLaneId: () => Promise<string | null>;
  openWebLink: TerminalWebLinkOpener;
};

/**
 * Connects a terminal's link providers to the openers a chat uses. The
 * runtime outlives this component, so the provider reads the opener through its
 * context object. The lane is asked for on the first hover, not on mount.
 */
export function TerminalPathLinkBridge({
  handleRef,
  runtimeRef,
  sessionId,
  runtimePin,
}: {
  handleRef: MutableRefObject<TerminalPathLinkHandle | null>;
  runtimeRef: MutableRefObject<{ pathLinks: TerminalPathLinkContext } | null>;
  sessionId: string;
  runtimePin: OpenProjectBinding | null;
}) {
  const navigate = useNavigate();
  const [owner, setOwner] = useState<{ key: string; laneId: string | null; chatSessionId: string | null } | null>(null);
  const laneReadRef = useRef<{ key: string; read: Promise<string | null> } | null>(null);
  const scopeKey = `${runtimePin?.key ?? ""}\0${sessionId}`;

  useEffect(() => {
    setOwner(null);
    laneReadRef.current = null;
    return () => {
      laneReadRef.current = null;
    };
  }, [scopeKey]);

  const ensureLaneId = useLatestCallback(async (): Promise<string | null> => {
    // A Settings terminal on the machine route has no session record, so no lane to read.
    if (isMachineScopePin(runtimePin)) return null;
    const held = laneReadRef.current;
    if (held?.key === scopeKey) return held.read;
    // A terminal's session ID names its shell, never the owner chat. Read both
    // owner fields together and discard a late response after a pin switch.
    const read = Promise.resolve().then(async (): Promise<string | null> => {
      try {
        const detail = await window.ade.sessions.get(sessionId, requireChatPin(runtimePin));
        if (!detail?.laneId || laneReadRef.current?.read !== read) return null;
        setOwner({ key: scopeKey, laneId: detail.laneId, chatSessionId: detail.chatSessionId ?? null });
        return detail.laneId;
      } catch (error) {
        logRendererDebugEvent("terminal.path_link_lane_read_failed", { error: error instanceof Error ? error.message : String(error) });
        return null;
      }
    });
    laneReadRef.current = { key: scopeKey, read };
    const resolved = await read;
    // A failed read is not remembered, so the next hover can try again.
    if (resolved === null && laneReadRef.current?.read === read) {
      laneReadRef.current = null;
      setOwner({ key: scopeKey, laneId: runtimeRef.current?.pathLinks.laneId ?? null, chatSessionId: null });
    }
    return resolved;
  });

  const currentOwner = owner?.key === scopeKey ? owner : null;
  const { openWorkspacePath } = useWorkspacePathOpener({
    laneId: currentOwner?.laneId ?? null,
    sessionId: currentOwner?.chatSessionId ?? null,
    navigate,
    runtimePin,
  });
  const openWebLink = useTerminalLinkOpener({ sessionId, runtimePin, readLaneId: ensureLaneId });
  handleRef.current = { openWorkspacePath, ensureLaneId, openWebLink };

  useEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    runtime.pathLinks.openWorkspacePath = openWorkspacePath;
    runtime.pathLinks.ensureLaneId = ensureLaneId;
    runtime.pathLinks.openWebLink = openWebLink;
  }, [ensureLaneId, openWebLink, openWorkspacePath, runtimeRef]);

  return null;
}

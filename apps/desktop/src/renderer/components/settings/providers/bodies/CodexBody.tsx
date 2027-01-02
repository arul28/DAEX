/**
 * Codex settings extras: installed plugins (`plugin/list`, 0.156) and loaded
 * hooks (`hooks/list`, 0.172) from a live app-server runtime on the page's
 * machine. List-only — no marketplace, install, trust or toggle.
 */
import { ArrowsClockwise, PuzzlePiece } from "@phosphor-icons/react";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { COLORS, SANS_FONT, SECTION_LABEL_STYLE } from "../../../lanes/laneDesignTokens";
import { Banner } from "../../../ui/notice";
import type { AgentChatCodexHook, AgentChatCodexPlugin } from "../../../../../shared/types";
import type { ProvidersViewContext } from "../types";
import { useSettingsReadPin } from "../../ProjectCopyScope";
import { isAdeUnavailableError } from "../../../../lib/adeAvailability";
import { extractError } from "../../../../lib/format";
import { requirePin } from "../../../../state/repositoryScope";
import { BRAND } from "../../../../../shared/brand";
import { isUnsupportedAdeActionError } from "../../../../../shared/codedError";
import { captureError } from "../../../../../shared/sentry/capture";

function originLabel(origin: AgentChatCodexPlugin["origin"]): string {
  switch (origin) {
    case "bundled":
      return "bundled";
    case "local":
      return "local";
    case "remote":
      return "installed remote";
    default: {
      const _exhaustive: never = origin;
      return _exhaustive;
    }
  }
}

/** An older brain, or DAEX Web, does not have the action: nothing failed. */
function isMissingAction(error: unknown): boolean {
  return isUnsupportedAdeActionError(error) || isAdeUnavailableError(error);
}

/** Hooks are extra: without them the plugins still show. A failure other than a missing action is reported. */
function noHooks(error: unknown): AgentChatCodexHook[] {
  if (!isMissingAction(error)) {
    captureError(error, {
      level: "warning",
      handled: true,
      tags: { area: "codex_settings", step: "list_hooks" },
      fingerprint: ["codex-settings", "list-hooks"],
    });
  }
  return [];
}

export function CodexBody(_props: { ctx: ProvidersViewContext }) {
  // A page about This computer has no scope pin; read through its own copy.
  const pin = useSettingsReadPin();
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const [plugins, setPlugins] = useState<AgentChatCodexPlugin[] | null>(null);
  const [hooks, setHooks] = useState<AgentChatCodexHook[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  /** Plugins can't be listed here at all, so the page leaves the card out. */
  const [missing, setMissing] = useState(false);
  const requestRef = useRef(0);

  const loadPlugins = useCallback(async () => {
    const request = ++requestRef.current;
    setRefreshing(true);
    setError(null);
    try {
      const target = requirePin(pinRef.current);
      const [nextPlugins, nextHooks] = await Promise.all([
        window.ade.agentChat.listCodexPlugins({}, target),
        window.ade.agentChat.listCodexHooks?.({}, target).catch(noHooks) ?? Promise.resolve([]),
      ]);
      if (request !== requestRef.current) return;
      setPlugins(nextPlugins);
      setHooks(nextHooks);
    } catch (err: unknown) {
      if (request !== requestRef.current) return;
      setPlugins(null);
      setHooks(null);
      if (isMissingAction(err)) setMissing(true);
      else setError(extractError(err));
    } finally {
      if (request === requestRef.current) setRefreshing(false);
    }
    // `pinKey` carries the pin's identity; a rebuilt pin is the same machine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinKey]);

  useEffect(() => {
    // Another computer's plugins never stand in while this one answers.
    setPlugins(null);
    setHooks(null);
    setMissing(false);
    void loadPlugins();
    return () => { requestRef.current += 1; };
  }, [loadPlugins]);

  if (missing) return null;
  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <header className="kit-card-head">
        <PuzzlePiece size={14} />
        Plugins
        <button type="button" className="kit-card-head-action" disabled={refreshing} onClick={() => { void loadPlugins(); }}>
          <ArrowsClockwise size={11} weight="bold" /> {refreshing ? "Refreshing…" : "Refresh"}
        </button>
      </header>
      <div style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textMuted, lineHeight: 1.5 }}>
        Installed Codex plugins from a live Codex chat. {BRAND.NAME} lists them; it does not install or toggle them.
      </div>
      {error ? (
        <Banner
          layout="inline"
          model={{
            id: "codex-plugins-error",
            tone: "error",
            title: error,
            report: { surface: "codex_plugins_list" },
          }}
        />
      ) : plugins == null ? (
        <div style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textMuted }}>Loading…</div>
      ) : plugins.length === 0 ? (
        <div style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textMuted }}>
          Open a Codex chat to see installed plugins.
        </div>
      ) : (
        <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 6 }}>
          {plugins.map((plugin) => (
            <li
              key={plugin.id}
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 12,
                fontSize: 12,
                fontFamily: SANS_FONT,
                color: COLORS.textPrimary,
              }}
            >
              <span>{plugin.name}</span>
              <span style={{ color: COLORS.textMuted }}>
                {plugin.enabled ? "on" : "off"} · {originLabel(plugin.origin)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {hooks && hooks.length > 0 ? (
        <>
          <div style={{ ...SECTION_LABEL_STYLE, marginTop: 8 }}>Hooks</div>
          <div style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textMuted, lineHeight: 1.5 }}>
            Hooks Codex loaded for that chat. {BRAND.NAME} lists them; trust or change them in Codex.
          </div>
          <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 6 }}>
            {hooks.map((hook) => (
              <li
                key={hook.key}
                title={hook.sourcePath}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 12,
                  fontSize: 12,
                  fontFamily: SANS_FONT,
                  color: COLORS.textPrimary,
                }}
              >
                <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {hook.eventName}{hook.matcher ? ` (${hook.matcher})` : ""}{hook.detail ? ` · ${hook.detail}` : ""}
                </span>
                <span style={{ color: COLORS.textMuted, flexShrink: 0 }}>
                  {hook.enabled ? "on" : "off"} · {hook.source} · {hook.trustStatus}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

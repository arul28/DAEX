import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { CaretRight } from "@phosphor-icons/react";
import { useBannerDismissals } from "../../../lib/bannerDismiss";
import {
  trackAppBannerClicked,
  trackAppBannerDismissed,
  trackAppBannerShown,
} from "../../../lib/bannerAnalytics";
import { FLOATS_OVER_BROWSER_PROPS } from "../overlayState";
import { Z_LAYERS } from "../zLayers";
import { Banner, isDurableDismiss, type BannerModel } from "./Banner";
import { useAppBannerAnchor } from "./appBannerAnchor";
import { useAppBannerEntries, type AppBannerEntry } from "./appBannerStore";
import { NOTICE_TONE_RANK } from "./noticeTones";

/**
 * Renders every registered app banner (see `appBannerStore.ts`).
 *
 * - Docked banners stack in flow under the top bar: ordered by priority band,
 *   then tone urgency, then registration. At most `MAX_DOCKED` show; the rest
 *   fold behind a "N more" toggle so a bad day never eats the window.
 * - Floating banners are short prompts, centered just below the docked stack
 *   (or the top bar when nothing is docked), over the app content, at most
 *   `MAX_FLOATING` at once.
 *
 * Mount exactly one, in `AppShell`, outside any project condition so account
 * and app-level banners reach the welcome screen too. With a project open the
 * banners portal into that project's content column (`appBannerAnchor.ts`), so
 * they start to the right of the project sidebar instead of across it.
 */

const MAX_DOCKED = 1;
const MAX_FLOATING = 2;

function byPriority(a: AppBannerEntry, b: AppBannerEntry): number {
  return (
    a.priority - b.priority ||
    NOTICE_TONE_RANK[a.model.tone] - NOTICE_TONE_RANK[b.model.tone] ||
    a.order - b.order
  );
}

export function AppBannerHost(): JSX.Element | null {
  const entries = useAppBannerEntries();
  const dismissals = useBannerDismissals();
  const [expanded, setExpanded] = useState(false);
  const anchor = useAppBannerAnchor();

  const { docked, floating } = useMemo(() => {
    const live = entries.filter(
      (entry) =>
        !(isDurableDismiss(entry.model.dismiss) &&
          dismissals.isDismissed(entry.model.dismiss.key, entry.model.dismiss.fingerprint)),
    );
    return {
      docked: live.filter((entry) => entry.placement === "docked").sort(byPriority),
      floating: live
        .filter((entry) => entry.placement === "floating")
        .sort(byPriority)
        .slice(0, MAX_FLOATING),
    };
  }, [entries, dismissals]);

  const handleDurableDismiss = useCallback(
    (model: BannerModel, d: { key: string; fingerprint: string }) => {
      trackAppBannerDismissed(model);
      dismissals.dismiss(d.key, d.fingerprint);
    },
    [dismissals],
  );

  const instrumentModel = useCallback((model: BannerModel): BannerModel => ({
    ...model,
    actions: model.actions?.map((action) => ({
      ...action,
      onClick: action.onClick
        ? () => {
          trackAppBannerClicked(model);
          action.onClick?.();
        }
        : undefined,
    })),
    dismiss: model.dismiss && "onDismiss" in model.dismiss
      ? {
        ...model.dismiss,
        onDismiss: () => {
          trackAppBannerDismissed(model);
          if (model.dismiss && "onDismiss" in model.dismiss) model.dismiss.onDismiss();
        },
      }
      : model.dismiss,
  }), []);

  const visible = docked.slice(0, MAX_DOCKED);
  const overflow = docked.slice(MAX_DOCKED);

  useEffect(() => {
    for (const entry of [...visible, ...(expanded ? overflow : []), ...floating]) {
      trackAppBannerShown(entry.model);
    }
  }, [visible, expanded, overflow, floating]);

  if (docked.length === 0 && floating.length === 0) return null;

  // One in-flow anchor: docked banners stack inside it, and floating prompts
  // hang just below its bottom edge — under the top bar when nothing is docked,
  // under the last docked banner otherwise — so a prompt never covers the text
  // of a banner that is already on screen.
  const host = (
    <div data-testid="app-banner-host" style={{ position: "relative", flexShrink: 0 }}>
      {docked.length > 0 ? (
        <div
          data-testid="app-banner-dock"
          style={{ display: "flex", flexDirection: "column", gap: 6, flexShrink: 0, margin: "6px 8px 0" }}
        >
          {visible.map((entry) => (
            <div
              key={entry.id}
              onClickCapture={(event) => {
                if ((event.target as HTMLElement | null)?.closest?.("a[href]")) {
                  trackAppBannerClicked(entry.model);
                }
              }}
            >
              <Banner
                model={instrumentModel(entry.model)}
                layout="docked"
                onDurableDismiss={(d) => handleDurableDismiss(entry.model, d)}
              />
            </div>
          ))}
          {overflow.length > 0 ? (
            <>
              <button
                type="button"
                className="ade-notice-more"
                onClick={() => setExpanded((prev) => !prev)}
                aria-expanded={expanded}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  alignSelf: "flex-start",
                  padding: "1px 4px",
                  border: "none",
                  borderRadius: 6,
                  background: "transparent",
                  color: "var(--color-muted-fg)",
                  fontFamily: "var(--font-sans)",
                  fontSize: 11.5,
                  fontWeight: 500,
                  cursor: "pointer",
                }}
              >
                <CaretRight
                  size={11}
                  weight="bold"
                  aria-hidden="true"
                  style={{ transition: "transform 120ms ease", transform: expanded ? "rotate(90deg)" : "none" }}
                />
                {expanded ? "Show fewer" : `${overflow.length} more notice${overflow.length === 1 ? "" : "s"}`}
              </button>
              {expanded
                ? overflow.map((entry) => (
                    <div
                      key={entry.id}
                      onClickCapture={(event) => {
                        if ((event.target as HTMLElement | null)?.closest?.("a[href]")) {
                          trackAppBannerClicked(entry.model);
                        }
                      }}
                    >
                      <Banner
                        model={instrumentModel(entry.model)}
                        layout="docked"
                        onDurableDismiss={(d) => handleDurableDismiss(entry.model, d)}
                      />
                    </div>
                  ))
                : null}
            </>
          ) : null}
        </div>
      ) : null}
      {floating.length > 0 ? (
        <div
          data-testid="app-banner-floating"
          style={{
            position: "absolute",
            top: "calc(100% + 8px)",
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: Z_LAYERS.floatingBanner,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 8,
            width: "max-content",
            maxWidth: "min(640px, calc(100% - 28px))",
            paddingTop: docked.length === 0 ? 2 : 0,
            pointerEvents: "none",
          }}
        >
          {floating.map((entry) => (
            <div
              key={entry.id}
              {...FLOATS_OVER_BROWSER_PROPS}
              style={{ pointerEvents: "auto", maxWidth: "100%" }}
              onClickCapture={(event) => {
                if ((event.target as HTMLElement | null)?.closest?.("a[href]")) {
                  trackAppBannerClicked(entry.model);
                }
              }}
            >
              <Banner
                model={instrumentModel(entry.model)}
                layout="floating"
                onDurableDismiss={(d) => handleDurableDismiss(entry.model, d)}
              />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
  return anchor ? createPortal(host, anchor) : host;
}

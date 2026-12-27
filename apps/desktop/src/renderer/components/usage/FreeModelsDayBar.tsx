import { useEffect } from "react";
import type { CloudFreeModelsState, CloudFreeModelsUsage } from "../../../shared/adeCloud";
import { adeFreeResetTime, adeFreeUsageNow } from "../../../shared/adeFreeModels";
import { refreshCloudAccountIfOlder } from "../../state/cloudAccountStore";
import { USAGE_NUMERIC_CLASS, usageLeftLevel } from "./usageDesign";
import "./freeModelsDayBar.css";

/** How often the bar asks for a newer answer while it is on screen. */
const REFRESH_MS = 10_000;

/** The day's allowance to draw in a DAEX Cloud card: only for an account that uses these models, where they run. */
export function freeModelsUsageInCards(state: CloudFreeModelsState | null | undefined): CloudFreeModelsUsage | null {
  return state?.available && state.consent === "granted" && !state.locked ? state.usage ?? null : null;
}

/**
 * What is left today of the account's DAEX Free Models: one percentage for
 * every model, and when it is full again, in the person's own time. Account
 * level, so no pin. It is current when it opens, and follows running chats
 * while the window is in front.
 */
export function FreeModelsDayBar({
  usage,
  title,
  hasNoBarModels = false,
}: {
  usage: CloudFreeModelsUsage;
  title?: string;
  /** True when DeepSeek/GLM no-bar models remain available even at 0%. */
  hasNoBarModels?: boolean;
}) {
  useEffect(() => {
    const read = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) refreshCloudAccountIfOlder(REFRESH_MS / 2);
    };
    read();
    const timer = window.setInterval(read, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);
  const { leftPercent, resetsAt } = adeFreeUsageNow(usage, Date.now());
  const left = `${leftPercent}% left${title ? "" : " today"}`;
  const resets = `Resets ${adeFreeResetTime(resetsAt)}`;
  return (
    <div className="ade-fm-day" data-testid="free-models-day-bar" data-left={leftPercent}>
      <div className="ade-fm-day-head">
        {title ? <span className="ade-fm-day-title">{title}</span> : null}
        <span className={`ade-fm-day-left ${USAGE_NUMERIC_CLASS}`}>{left}</span>
        <span className={`ade-fm-day-reset ${USAGE_NUMERIC_CLASS}`}>{resets}</span>
      </div>
      <div
        className="kit-meter"
        role="meter"
        aria-label={title ?? "Left today"}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={leftPercent}
        aria-valuetext={`${left}. ${resets}`}
        data-level={usageLeftLevel(leftPercent)}
      >
        <span style={{ width: `${leftPercent}%` }} />
      </div>
      {leftPercent === 0 && hasNoBarModels ? (
        <div className="ade-fm-day-nobar" data-testid="free-models-day-nobar">
          <span className="ade-fm-day-nobar-dot" aria-hidden />
          <span>DeepSeek &amp; GLM are still available</span>
        </div>
      ) : null}
    </div>
  );
}

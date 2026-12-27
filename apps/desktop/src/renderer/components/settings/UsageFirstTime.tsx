import { ChartBar, Fire, Gauge } from "@phosphor-icons/react";
import { useNavigate } from "react-router-dom";
import { BRAND } from "../../../shared/brand";
import { navigateToAppTarget } from "../../lib/openExternal";
import { useAppStore } from "../../state/appStore";
import { providerColor } from "../usage/providerColors";
import { SettingsEmptyPage, type SettingsEmptyPoint } from "./primitives/SettingsEmptyPage";
import { useProvidersReachable } from "./useAccountProviders";

const POINTS: readonly SettingsEmptyPoint[] = [
  { icon: <ChartBar size={18} weight="duotone" />, title: "Tokens and cost", text: "What you used each day, and which models used it." },
  { icon: <Gauge size={18} weight="duotone" />, title: "Plan limits", text: "How much is left on the AI plans you connect." },
  { icon: <Fire size={18} weight="duotone" />, title: "Activity", text: "The days you worked, and your streak." },
];

/** Each day's height, split between three providers from the bottom up. */
const DAYS: ReadonlyArray<readonly [number, number, number]> = [
  [8, 4, 0], [14, 0, 5], [10, 9, 0], [20, 6, 4], [16, 12, 0], [9, 5, 3], [24, 8, 6],
  [18, 16, 0], [28, 9, 5], [22, 14, 8], [34, 10, 6], [27, 18, 9], [38, 14, 8], [44, 17, 10],
];

/** The page's own shape, small: three numbers and the daily chart. It has no numbers, so it can't pass for real ones. */
function UsagePreview() {
  const colors = [providerColor("claude"), providerColor("codex"), providerColor("gemini")];
  return (
    <svg className="ade-usage-preview" viewBox="0 0 520 184" aria-hidden>
      <path d="M0 14A14 14 0 0 1 14 0H506A14 14 0 0 1 520 14V184H0Z" fill="#14122b" fillOpacity="0.9" />
      <path d="M0.5 184V14A13.5 13.5 0 0 1 14 0.5H506A13.5 13.5 0 0 1 519.5 14V184" fill="none" stroke="#fff" strokeOpacity="0.2" />
      {["Tokens", "Cost", "Active days"].map((label, index) => (
        <g key={label} transform={`translate(${22 + index * 166} 0)`}>
          <text y="28" fontSize="11.5" fill="#fff" fillOpacity="0.62">{label}</text>
          <rect y="37" width={[74, 58, 40][index]} height="13" rx="4" fill="#fff" fillOpacity="0.82" />
        </g>
      ))}
      <path d="M0 68H520" stroke="#fff" strokeOpacity="0.12" />
      {[100, 134].map((y) => <path key={y} d={`M22 ${y}H498`} stroke="#fff" strokeOpacity="0.09" strokeDasharray="2 5" />)}
      {DAYS.map((parts, day) => {
        let top = 172;
        return parts.map((part, index) => {
          if (part === 0) return null;
          const height = part * 1.25;
          top -= height;
          return <rect key={`${day}:${index}`} x={22 + day * 34.6} y={top} width="26" height={Math.max(1, height - 1.5)} rx="2.5" fill={colors[index]} />;
        });
      })}
      <path d="M22 173.500H498" stroke="#fff" strokeOpacity="0.2" />
    </svg>
  );
}

/** Settings › Usage before anyone has used anything: what the page is for, and how it fills. */
export function UsageFirstTime() {
  const navigate = useNavigate();
  const setStandaloneSettingsOpen = useAppStore((state) => state.setStandaloneSettingsOpen);
  const providersReachable = useProvidersReachable();
  const goHome = () => {
    setStandaloneSettingsOpen(false);
    navigate("/work");
  };
  return (
    <SettingsEmptyPage
      art={<UsagePreview />}
      sky="50% 62%"
      title="Your usage will show up here"
      text={`As you use AI models in ${BRAND.NAME}, this page fills in with your tokens, cost and activity. It starts with your first task.`}
      actions={(
        <>
          <button type="button" className="ade-modern-btn" data-tone="primary" onClick={goHome}>Start your first task</button>
          {providersReachable ? (
            <button type="button" className="ade-modern-btn" onClick={() => navigateToAppTarget({ kind: "settings", tab: "agents" })}>Connect an AI plan</button>
          ) : null}
        </>
      )}
      points={POINTS}
    />
  );
}

import { GearSix, Gift, GithubLogo } from "@phosphor-icons/react";
import {
  cloudAccountComputers,
  cloudCatalogOf,
  cloudEarnedHoursOf,
  cloudFreePlanOf,
  cloudHoursLeftMilli,
  cloudPlanLabelOf,
  cloudReferralOf,
  cloudSmallUsesHours,
  formatCloudDate,
  type CloudAccountState,
} from "../../../shared/adeCloud";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { openInviteDialog } from "../../lib/invitePill";
import { navigateToAppTarget } from "../../lib/openExternal";
import { CloudMark } from "../remoteTargets/cloudBrand";
import {
  NO_GITHUB_DETAIL,
  cloudFreeGithubHeroLine,
  connectGithubForCloud,
  connectGithubForCreditsTitle,
  freePlanGithubHold,
  type CloudFreeGithubHoldFacts,
} from "../settings/cloudDashboard/CloudFreeGithubNotice";
import { cn } from "../ui/cn";
import { USAGE_NUMERIC_CLASS, USAGE_TEXT, usageLeftLevel, usageLeftLevelColor } from "./usageDesign";
import { BRAND } from "../../../shared/brand";

/**
 * ADE Cloud's meter, the first one in the header's usage control: the credits
 * work can still use (the plan's left plus earned ones) against this
 * period's. The account comes from `state/cloudAccountStore.ts`.
 *
 * Account level, so no pin. Only an account ADE Cloud lets in sees it.
 */

const RING_SIZE = 22;
const RING_STROKE = 1.5;
const CLOUD_RING_COLOR = "var(--adec-400)";
/** The meter's fill while there's plenty left: the dashboard's dusk gradient. */
const BRAND_FILL = "linear-gradient(90deg, var(--adec-500), var(--adec-rose))";

/**
 * Hours left now and the period's total, both counting earned hours: the
 * plan's included hours plus the earned hours there were at the period's
 * start (left now plus used this period), so the total holds still while
 * earned hours are used.
 */
function hoursOf(state: CloudAccountState): { leftMilli: number; totalMilli: number; earnedMilli: number } {
  const earned = cloudEarnedHoursOf(state);
  const includedMilli = typeof state.hours?.includedMilli === "number" && Number.isFinite(state.hours.includedMilli)
    ? state.hours.includedMilli
    : 0;
  return {
    leftMilli: cloudHoursLeftMilli(state),
    totalMilli: Math.max(0, includedMilli) + earned.leftMilli + earned.usedThisPeriodMilli,
    earnedMilli: earned.leftMilli,
  };
}

/**
 * A free account whose credits a GitHub rule holds, with none to show: the
 * server sends 0 of 0 then. The meter says what unlocks them instead of a red
 * empty ring (a new account would read it as "no free credits at all").
 * Null when the meter has real credits to show.
 */
function heldWithNothing(state: CloudAccountState): CloudFreeGithubHoldFacts | null {
  const hold = freePlanGithubHold(state);
  return hold && hoursOf(state).totalMilli <= 0 ? hold : null;
}

/** The held meter's one line: "Connect GitHub to use your 500 free credits", or when they start. */
function heldTitle(hold: CloudFreeGithubHoldFacts, state: CloudAccountState): string {
  if (hold.reason === "no_github") return connectGithubForCreditsTitle(hold.freeCredits);
  const github = cloudFreePlanOf(state).github;
  return (github ? cloudFreeGithubHeroLine(github) : null) ?? `${BRAND.CLOUD_NAME} free credits`;
}

function hoursLeftPct(state: CloudAccountState): number {
  const { leftMilli, totalMilli } = hoursOf(state);
  return totalMilli > 0 ? (leftMilli / totalMilli) * 100 : 0;
}

/** "ADE Cloud 43.8 of 100 credits left" for the control's title. */
export function headerCloudTitle(state: CloudAccountState): string {
  const held = heldWithNothing(state);
  if (held) return `${BRAND.CLOUD_NAME}: ${heldTitle(held, state)}`;
  const { leftMilli, totalMilli } = hoursOf(state);
  const words = cloudUnitWords(state);
  return `${BRAND.CLOUD_NAME} ${words.num(leftMilli)} of ${words.num(totalMilli)} credits left`;
}

/** The ring: credits left in ADE Cloud's violet, amber at 20% left, red at 5%; the pale arc is what's used. */
export function HeaderCloudRing({ state }: { state: CloudAccountState }) {
  // Held with nothing to show: a calm, whole violet ring (nothing used, nothing low), never red.
  const held = heldWithNothing(state) != null;
  const left = held ? 100 : Math.max(0, Math.min(100, Math.round(hoursLeftPct(state))));
  const color = held ? CLOUD_RING_COLOR : usageLeftLevelColor(usageLeftLevel(left), CLOUD_RING_COLOR);
  const used = 100 - left;
  const center = RING_SIZE / 2;
  const radius = (RING_SIZE - RING_STROKE) / 2;
  const circumference = 2 * Math.PI * radius;
  const usedDash = (used / 100) * circumference;
  const unshaded = `color-mix(in srgb, ${color} 12%, var(--color-fg))`;
  return (
    <span
      className="relative inline-flex shrink-0 items-center justify-center"
      style={{ width: RING_SIZE, height: RING_SIZE }}
      title={headerCloudTitle(state)}
      data-usage-provider="ade-cloud"
      data-usage-left={held ? undefined : String(left)}
      data-usage-held={held ? "github" : undefined}
    >
      <svg width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} aria-hidden="true">
        <circle cx={center} cy={center} r={radius} fill="none" stroke={color} strokeWidth={RING_STROKE} />
        {used > 0 ? (
          <circle
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            stroke={unshaded}
            strokeOpacity={0.35}
            strokeWidth={RING_STROKE}
            strokeDasharray={used >= 100 ? undefined : `${usedDash} ${circumference - usedDash}`}
            transform={`rotate(-90 ${center} ${center})`}
          />
        ) : null}
      </svg>
      <span className="absolute inset-0 flex items-center justify-center" aria-hidden="true">
        <CloudMark size={13} brand bold />
      </span>
    </span>
  );
}

/** The popover's signature top strip: dusk-tinted credits headroom, reset date, computers, and quick actions. */
export function HeaderCloudPanel({ state, onNavigate }: { state: CloudAccountState; onNavigate: () => void }) {
  const pct = hoursLeftPct(state);
  const hours = hoursOf(state);
  const words = cloudUnitWords(state);
  const computers = cloudAccountComputers(state);
  // Free with sponsored cards off (the server's rule on): Small uses credits too.
  const smallUsesHours = cloudSmallUsesHours(cloudCatalogOf(state));
  // The invite action shows only with a referral; with no rewards left there is nothing to invite to.
  const canInvite = (cloudReferralOf(state)?.rewardsLeft ?? 0) > 0;
  const open = () => {
    onNavigate();
    navigateToAppTarget({ kind: "settings", tab: "ade-cloud" });
  };
  const metaParts = [
    `${computers.total}/${computers.limit} computers`,
    `${state.computers?.awake ?? 0} awake`,
    smallUsesHours ? `Small uses ${words.noun}` : "Small unlimited",
    ...(hours.earnedMilli > 0 ? [`+${words.short(hours.earnedMilli)} earned`] : []),
    ...(state.extraHours?.available ? [`${words.extra} ${state.extraHours.enabled ? "on" : "off"}`] : []),
  ];
  const level = usageLeftLevel(pct);
  const held = heldWithNothing(state);
  return (
    <section className="usage-cloud-deck" aria-label={BRAND.CLOUD_NAME}>
      <div className="usage-cloud-head">
        <CloudMark size={15} brand bold />
        <span className={cn("font-semibold text-fg", USAGE_TEXT.body)}>{BRAND.CLOUD_NAME}</span>
        <span className="adec-plan-word">{cloudPlanLabelOf(state, cloudCatalogOf(state))}</span>
        <span className="usage-cloud-actions">
          {canInvite ? (
            <button
              type="button"
              onClick={() => {
                onNavigate();
                openInviteDialog("header");
              }}
              aria-label={`Invite friends, get ${words.noun}`}
              title={`Invite friends, get ${words.noun}`}
            >
              <Gift size={13} weight="regular" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => open()}
            aria-label={`Open ${BRAND.CLOUD_NAME} settings`}
            title={`Open ${BRAND.CLOUD_NAME}`}
          >
            <GearSix size={13} weight="regular" />
          </button>
        </span>
      </div>
      {held ? (
        <HeldCloudCredits hold={held} state={state} onNavigate={onNavigate} />
      ) : (
      <>
      <div className="usage-cloud-metric">
        <span className={cn("usage-cloud-hero-num", USAGE_NUMERIC_CLASS)}>
          {words.num(hours.leftMilli)}
          <span className="usage-cloud-hero-total">{` / ${words.num(hours.totalMilli)} ${words.noun} left`}</span>
        </span>
        {state.billing?.periodEnd ? (
          <span className={cn("text-muted-fg", USAGE_TEXT.micro)}>
            {state.billing.cancelAtPeriodEnd ? "Ends" : "Resets"} {formatCloudDate(state.billing.periodEnd)}
          </span>
        ) : null}
      </div>
      <div className="kit-meter usage-cloud-meter" data-level={level}>
        <span style={{ width: `${Math.max(0, Math.min(100, pct))}%`, background: level == null ? BRAND_FILL : undefined }} />
      </div>
      <div className={cn("truncate text-muted-fg", USAGE_TEXT.micro)} title={metaParts.join(" · ")}>
        {metaParts.join(" · ")}
      </div>
      </>
      )}
    </section>
  );
}

/**
 * The deck while a GitHub rule holds the free credits and there are none to
 * show: what unlocks them, with the one click when that is connecting GitHub
 * (GitHub opens in the browser; the popover closes so the person can go).
 */
function HeldCloudCredits({ hold, state, onNavigate }: { hold: CloudFreeGithubHoldFacts; state: CloudAccountState; onNavigate: () => void }) {
  const noGithub = hold.reason === "no_github";
  return (
    <div className="usage-cloud-held" data-testid="header-cloud-held" data-hold={hold.reason}>
      <div className="usage-cloud-held-title">{heldTitle(hold, state)}</div>
      {noGithub ? <div className={cn("text-muted-fg", USAGE_TEXT.micro)}>{NO_GITHUB_DETAIL}</div> : null}
      {noGithub ? (
        <button
          type="button"
          className="kit-btn kit-btn-primary usage-cloud-held-action"
          data-size="sm"
          data-testid="header-cloud-connect-github"
          onClick={() => {
            onNavigate();
            connectGithubForCloud("header_meter");
          }}
        >
          <GithubLogo size={13} weight="fill" aria-hidden />
          Connect GitHub
        </button>
      ) : null}
    </div>
  );
}

import { connectGithubForCloud } from "../../lib/githubConnect";
import { GearSix, Gift } from "@phosphor-icons/react";
import {
  cloudAccountComputers,
  cloudCatalogOf,
  cloudCreditsWaitingForGithub,
  cloudEarnedHoursOf,
  cloudHoursShownMilli,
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
  CloudFreeGithubHold,
  cloudFreeCreditsHoldActions,
  cloudFreeGithubHoldTitle,
  cloudFreeGithubHoldTone,
  freePlanGithubHold,
  useCloudFreeUnlock,
  type CloudFreeGithubHoldFacts,
} from "../settings/cloudDashboard/CloudFreeGithubNotice";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { NoticeActions } from "../ui/notice";
import { refreshCloudAccount } from "../../state/cloudAccountStore";
import { cn } from "../ui/cn";
import { FreeModelsDayBar, freeModelsUsageInCards } from "./FreeModelsDayBar";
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
 * earned hours are used. No GitHub yet, the free plan's credits count in
 * (`cloudCreditsWaitingForGithub`): a full ring, never "0 of 0".
 */
function hoursOf(state: CloudAccountState): { leftMilli: number; totalMilli: number; earnedMilli: number } {
  const earned = cloudEarnedHoursOf(state);
  const includedMilli = includedMilliOf(state);
  return {
    leftMilli: cloudHoursShownMilli(state),
    totalMilli: Math.max(0, includedMilli) + cloudCreditsWaitingForGithub(state).totalMilli + earned.leftMilli + earned.usedThisPeriodMilli,
    earnedMilli: earned.leftMilli,
  };
}

/** The plan's credits as the server sent them (0 while a GitHub rule holds them). */
function includedMilliOf(state: CloudAccountState): number {
  const included = state.hours?.includedMilli;
  return typeof included === "number" && Number.isFinite(included) ? Math.max(0, included) : 0;
}

/**
 * A GitHub hold on the free credits and where the meter draws it: "under" the
 * credits while GitHub isn't connected (they show as usual, with the note to
 * connect first), "instead" of them only when the server held the plan's
 * credits (sent 0 of them) and nothing else is left, since a red empty ring
 * would read as "no free credits at all". Credits the server did send (a
 * paid plan used up with an old hold) keep their real ring. Null when
 * there's nothing to say.
 */
function githubHoldOf(state: CloudAccountState): { hold: CloudFreeGithubHoldFacts; placement: "under" | "instead" } | null {
  const hold = freePlanGithubHold(state);
  if (!hold) return null;
  if (hold.reason === "no_github" && cloudCreditsWaitingForGithub(state).totalMilli > 0) return { hold, placement: "under" };
  // Spent invite credits count as nothing left, the rule Settings and the phone use too.
  if (includedMilliOf(state) <= 0 && hoursOf(state).leftMilli <= 0) return { hold, placement: "instead" };
  // Credits still to show (e.g. bonus credits): keep the GitHub hold visible right under them.
  return { hold, placement: "under" };
}

function hoursLeftPct(state: CloudAccountState): number {
  const { leftMilli, totalMilli } = hoursOf(state);
  return totalMilli > 0 ? (leftMilli / totalMilli) * 100 : 0;
}

/** "ADE Cloud 43.8 of 100 credits left" for the control's title. */
export function headerCloudTitle(state: CloudAccountState): string {
  const github = githubHoldOf(state);
  const title = github ? cloudFreeGithubHoldTitle(github.hold, "credits") : null;
  if (github?.placement === "instead") return `${BRAND.CLOUD_NAME}: ${title}`;
  const { leftMilli, totalMilli } = hoursOf(state);
  const words = cloudUnitWords(state);
  return `${BRAND.CLOUD_NAME} ${words.num(leftMilli)} of ${words.num(totalMilli)} credits left${title ? `. ${title}` : ""}`;
}

/** The ring: credits left in ADE Cloud's violet, amber at 20% left, red at 5%; the pale arc is what's used. */
export function HeaderCloudRing({ state }: { state: CloudAccountState }) {
  // Held with nothing to show: a calm, whole violet ring (nothing used, nothing low), never red.
  const held = githubHoldOf(state)?.placement === "instead";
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
  const github = githubHoldOf(state);
  const freeModelsUsage = freeModelsUsageInCards(state.freeModels);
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
      {github?.placement === "instead" ? (
        <HeldCloudCredits hold={github.hold} state={state} onNavigate={onNavigate} />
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
      {github ? <div className="mt-1"><HeldCloudCredits hold={github.hold} state={state} onNavigate={onNavigate} /></div> : null}
      </>
      )}
      {freeModelsUsage ? (
        <FreeModelsDayBar
          usage={freeModelsUsage}
          title={`${BRAND.NAME} Free Models`}
          hasNoBarModels={(state.freeModels?.noBarModelIds?.length ?? 0) > 0}
        />
      ) : null}
    </section>
  );
}

/**
 * A GitHub hold on the free credits, drawn as everywhere else
 * (`CloudFreeGithubHold`), with its one click: under the credits while GitHub
 * isn't connected, in their place when the server held them all
 * (`githubHoldOf`). Connecting opens GitHub in the browser, so the popover
 * closes.
 */
function HeldCloudCredits({ hold, state, onNavigate }: { hold: CloudFreeGithubHoldFacts; state: CloudAccountState; onNavigate: () => void }) {
  const { busy, addCard } = useCloudFreeUnlock({ purpose: "credits" });
  const { connecting } = useGithubAccountApp();
  // The popover is narrow: the actions go under the hold, so its one line stays one line.
  return (
    <div data-testid="header-cloud-held" data-hold={hold.reason} className="flex flex-col gap-2">
      <CloudFreeGithubHold hold={hold} purpose="credits" plusIncludedMilli={state.catalog?.plans?.plus?.includedMilli ?? null} />
      <NoticeActions
        tone={cloudFreeGithubHoldTone(hold, "credits")}
        actions={cloudFreeCreditsHoldActions(hold, {
          addCard: () => void addCard(),
          cardBusy: busy,
          connectGithub: () => {
            onNavigate();
            connectGithubForCloud("header_meter");
          },
          switchGithub: () => {
            onNavigate();
            connectGithubForCloud("header_meter", { pickAccount: true });
          },
          connecting,
          seePlans: () => {
            onNavigate();
            navigateToAppTarget({ kind: "settings", tab: "ade-cloud" });
          },
          checkAgain: refreshCloudAccount,
        })}
      />
    </div>
  );
}

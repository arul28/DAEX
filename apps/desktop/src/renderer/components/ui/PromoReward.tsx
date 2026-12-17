import { PROMO_KEEPS, type PromoRewardWords } from "../../../shared/promoReward";
import "./promoReward.css";

/** The gift, drawn here: the signed-out web entry stays free of the shared icon chunks. */
export function GiftMark({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <rect x="2" y="7" width="16" height="4" rx="1" />
      <path d="M3.5 11v5.5a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V11M10 7v10M10 7C9 1 4 1 4 4.5Q4 7 10 7C11 1 16 1 16 4.5Q16 7 10 7Z" />
    </svg>
  );
}

/** The code as a coupon stub. */
export const PromoCode = ({ code }: { code: string }) => <span className="ade-reward-code">{code}</span>;

/**
 * A promo code's credits as the gift they are: the amount with its code, and
 * one muted line on when they land; once paid, the amount alone. One card on
 * the sign-in screens, the DAEX Cloud page and Settings; each host gives it its
 * own colours through `--reward-*` (`promoReward.css`).
 */
export function PromoReward({ code, words, onRemove }: {
  code: string;
  words: PromoRewardWords;
  /** Offers to take the code off (the sign-in box, before it is used). */
  onRemove?: () => void;
}) {
  return (
    <div className="ade-reward" role="status" title={PROMO_KEEPS} data-testid="promo-reward">
      <span className="ade-reward-tile"><GiftMark size={20} /></span>
      <div className="ade-reward-body">
        <div className="ade-reward-head">
          <strong>{words.title}</strong>
          {words.when ? <PromoCode code={code} /> : null}
        </div>
        {words.when ? <p>{words.when}</p> : null}
      </div>
      {onRemove ? (
        <button type="button" className="ade-reward-remove" aria-label={`Remove the code ${code}`} title="Remove code" onClick={onRemove}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <path d="m2.5 2.5 7 7m0-7-7 7" />
          </svg>
        </button>
      ) : null}
    </div>
  );
}

import { useId, useState } from "react";
import { AppleLogo, CaretDown, Clock } from "@phosphor-icons/react";
import { capitalizeCloudPhrase } from "../../../shared/adeCloud";
import { cloudRateCompactCounted, type CloudAdsView } from "../../../shared/cloudAdPriceWords";
import { cloudMacRatePair, cloudMacRateText, cloudMacShapeText, cloudMacStopText, cloudMacTimeAt, type CloudMacOffer } from "../../../shared/cloudMac";
import type { CloudUnitWords } from "../../../shared/cloudUnitWords";
import { cn } from "../ui/cn";
import { CloudHardware, type CloudSizeExtraKind } from "./CloudSizeStepper";

type MacFacts = {
  compact?: boolean;
  offer: CloudMacOffer;
  /** The account's hours left, for how long they last on a Mac; null before the account is read. */
  leftMilli: number | null;
  words: CloudUnitWords;
  view: CloudAdsView | null;
  /** The start pays the full price whatever the ads (for example, a batch): its price and the time left are at it. */
  fullPrice?: boolean;
};

/** The DAEX Cloud Mac as the size picker's third kind (`CloudSizeStepper`), where the account is offered one. */
export function cloudMacKind({ on, onPick, ...facts }: MacFacts & { on: boolean; onPick: () => void }): CloudSizeExtraKind {
  const { offer, words, view, fullPrice } = facts;
  return {
    label: "Mac",
    runs: "Xcode and the iOS Simulator",
    rate: cloudRateCompactCounted(cloudMacRatePair(offer), fullPrice ? null : view, words, "minute"),
    on,
    onPick,
    facts: <CloudMacKindFacts {...facts} />,
  };
}

/** The Mac has one size: what it is, its price, and what a stop keeps (closed until asked for). */
function CloudMacKindFacts({ compact, offer, leftMilli, words, view: adsView, fullPrice = false }: MacFacts) {
  const view = fullPrice ? null : adsView;
  const [stopOpen, setStopOpen] = useState(false);
  const stopId = useId();
  const time = leftMilli == null ? null : cloudMacTimeAt(offer, leftMilli, view);
  return (
    <div className="adecs-mac" data-ade-cloud-mac-offer>
      {compact ? (
        <CloudHardware cpu={offer.cpu} memoryGb={offer.memoryGb} diskGb={offer.driveGb} mac />
      ) : (
        <>
          <span className="adecs-face-title">
            <AppleLogo size={15} weight="fill" aria-hidden />
            <b>{offer.label || "Mac"}</b>
          </span>
          <span className="adecs-face-sub">{cloudMacShapeText(offer)}</span>
        </>
      )}
      <div className="adecs-facts">
        {time ? <span className="adecs-left" title={`Your ${words.noun} last ${time} on a Mac.`}>{compact ? <Clock size={14} aria-hidden /> : null}<b className="kit-num" data-face="ui">{time}</b> {compact ? "left" : "left on a Mac"}</span> : null}
        <span className="adecs-price kit-num" data-face="ui">{capitalizeCloudPhrase(cloudMacRateText(offer, words, view))}</span>
        <button
          type="button"
          className="adecs-mac-stop"
          aria-expanded={stopOpen}
          aria-controls={stopId}
          onClick={() => setStopOpen((value) => !value)}
        >
          What stays when it stops
          <CaretDown size={8} weight="bold" className={cn("shrink-0 transition-transform duration-150", stopOpen && "rotate-180")} aria-hidden />
        </button>
        {stopOpen ? <span id={stopId}>{cloudMacStopText(offer)}</span> : null}
      </div>
    </div>
  );
}

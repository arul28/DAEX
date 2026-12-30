import { freeModelsSheet } from "./freeModelsSheet";
import { BRAND } from "../../../../shared/brand";
import { useState } from "react";
import { LockSimpleOpen, Megaphone, ShareNetwork } from "@phosphor-icons/react";
import type { CloudSponsoredConsent } from "../../../../shared/adeCloud";
import { cloudAccountGeneration, setCloudFreeModelsConsent } from "../../../state/cloudAccountStore";
import { ipcErrorMessage } from "../../../lib/format";
import { showToast } from "../../app/toast/toastStore";
import { Dialog, DialogTitle } from "../../ui/dialog";
import { NoticeCloseButton } from "../../ui/notice/NoticeParts";
import { DaexRoundMark } from "../ProviderLogos";
import "./adeFreeModelsConsent.css";

/**
 * The one-time sheet before a person's first ADE Free Models chat
 * (`shared/adeFreeModels.ts`): these models are free because their chats show
 * ads, and what Gravity, who hosts them, receives. The answer is saved on the
 * account server, so it holds on every machine, the web and the phone.
 * Shown only where the law needs a yes first: elsewhere the account state
 * already says `granted`, and nothing asks.
 * The owner chose a filled Agree; "Disable ads" stays the same size and fully visible.
 *
 * The owner chose these few words (2026-12-15). What Gravity and other model
 * providers get in full is on the Privacy page (`/privacy#sponsored`).
 */

/**
 * The version of the terms this sheet's text states, sent with every answer
 * it saves. Its own number, not the server's newest: bump it only with a
 * change to the text below that the server's terms version matches.
 */
export const ADE_FREE_MODELS_SHEET_TERMS_VERSION = 3;

function AdeFreeModelsConsentDialog({ generation, onDone }: { generation: number; onDone: (answer: CloudSponsoredConsent | null) => void }) {
  const [busy, setBusy] = useState<CloudSponsoredConsent | null>(null);
  const answer = (consent: CloudSponsoredConsent) => {
    setBusy(consent);
    void setCloudFreeModelsConsent(consent, ADE_FREE_MODELS_SHEET_TERMS_VERSION, generation).then(
      () => onDone(consent),
      (error: unknown) => {
        if (generation !== cloudAccountGeneration()) return onDone(null);
        setBusy(null);
        showToast({ tone: "error", title: "Couldn't save your answer", message: ipcErrorMessage(error) || "Try again in a moment." });
      },
    );
  };
  const title = `Use ${BRAND.NAME} Free Models?`;
  const lead = "Free on any plan, because ads pay for them.";
  return (
    <Dialog
      open
      size="sm"
      hideHeader
      titleInBody
      title={title}
      description={lead}
      tone="accent"
      panelClassName="ade-fmc-panel"
      bodyPadding={false}
      dismissible={busy === null}
      onOpenChange={(open) => {
        if (!open && busy === null) onDone(null);
      }}
      actions={[
        { label: "Disable ads", variant: "secondary", busy: busy === "declined", disabled: busy !== null, onClick: () => answer("declined") },
        { label: "Agree", variant: "solid", busy: busy === "granted", disabled: busy !== null, onClick: () => answer("granted") },
      ]}
      testId="ade-free-models-consent"
    >
      <div className="ade-fmc" data-ph-unmask="">
        <header className="ade-fmc-head">
          <DaexRoundMark size={44} className="ade-fmc-mark" />
          <div className="ade-fmc-titles">
            <DialogTitle className="ade-fmc-title">{title}</DialogTitle>
            <p className="ade-fmc-lead">{lead}</p>
          </div>
          <NoticeCloseButton
            onClick={() => {
              if (busy === null) onDone(null);
            }}
            label={`Close ${title}`}
            title="Close"
            disabled={busy !== null}
            size={26}
          />
        </header>
        <ul className="ade-fmc-facts">
          <li className="ade-fmc-fact">
            <Megaphone size={18} className="ade-fmc-icon" aria-hidden />
            <p className="ade-fmc-fact-lead">An ad after each reply</p>
          </li>
          <li className="ade-fmc-fact">
            <ShareNetwork size={18} className="ade-fmc-icon" aria-hidden />
            <div>
              <p className="ade-fmc-fact-lead">Partially powered by our partner, Gravity</p>
              <p className="ade-fmc-fact-detail">Gravity may collect chat info to improve its ads.</p>
            </div>
          </li>
          <li className="ade-fmc-fact">
            <LockSimpleOpen size={18} className="ade-fmc-icon" aria-hidden />
            <p className="ade-fmc-fact-lead">Best for work that isn't private</p>
          </li>
        </ul>
      </div>
    </Dialog>
  );
}

/**
 * Opens the sheet and resolves with the answer once the account saved it:
 * "granted", "declined" (the caller says ads are off, with the way back on), or
 * null when it was closed with no answer (nothing saved). A failed save keeps
 * the sheet open with its toast. One sheet at a time: a second ask gets the
 * open one's answer.
 */
export const askAdeFreeModelsConsentAnswer = freeModelsSheet<CloudSponsoredConsent>(
  "ade-free-models-consent",
  (onDone, generation) => <AdeFreeModelsConsentDialog generation={generation} onDone={onDone} />,
);

/** `askAdeFreeModelsConsentAnswer`, true only for a saved yes. */
export function askAdeFreeModelsConsent(): Promise<boolean> {
  return askAdeFreeModelsConsentAnswer().then((answer) => answer === "granted");
}

/**
 * Says ads are off after a no, with the way back on, where no recovery card
 * can (the model picker, a hand-off): `message` is what to do instead.
 * `onTurnedOn` runs once the yes is saved.
 */
export function toastFreeModelsAdsOff(message: string, onTurnedOn?: () => void): void {
  showToast({
    id: "ade-free-models-ads-off",
    tone: "info",
    title: "Ads are off",
    message,
    actions: [{
      label: "Turn ads on",
      onClick: () => {
        void askAdeFreeModelsConsent().then((granted) => {
          if (granted) onTurnedOn?.();
        });
      },
    }],
  });
}

import { useState } from "react";
import { isCloudSignInRestart } from "../../../../shared/cloudSignInStep";
import { useCopyToClipboard } from "../../../hooks/useCopyToClipboard";
import { useStreamerMode } from "../../../lib/streamerMode";
import { extractError } from "../../../lib/format";
import { Banner } from "../../ui/notice";

const notReady = "The computer isn't ready for the code yet. Try again in a moment.";
const refused = "The code didn't work. Open the sign-in page again for a new one.";

/** What the computer said to a sent code (`accepted`: the sign-in took it; `pending`: no verdict yet). */
export type CloudSignInCodeSent = "accepted" | "pending";

/** Give a hidden device code a copy target without putting its value into a notice. */
export function CopyHiddenCloudCode({ code }: { code: string }) {
  const { copy, isCopied } = useCopyToClipboard();
  return (
    <button type="button" className="kit-btn" data-size="sm" onClick={() => void copy(code, code)}>
      {isCopied(code) ? "Copied" : "Copy code"}
    </button>
  );
}

/**
 * The code from a provider's sign-in page (Claude's `url_paste`: the page
 * shows a code that goes back to the computer's sign-in job). It goes to the
 * ADE Cloud computer the launch made, never this window's machine: the
 * account server runs it on that computer, chosen by its instance id
 * (`POST /cloud/instances/:id/sign-ins/:job/code`), on desktop and web alike.
 * It reads "Checking the code…" while the computer reads its verdict
 * (`verdict` on the answer, from a DAEX that reports one; an older computer
 * answers `pending`), and `onSent` gets that verdict: the launch's step then
 * shows its own "Verifying sign-in…" in the box's place. A refused code shows
 * the reason, and the field stays. Callers key it on the job and its link,
 * so a new link (a restart) starts it fresh.
 */
export function CloudSignInCodeField({
  jobId,
  instanceId,
  className,
  sendClassName = "kit-btn kit-btn-primary",
  onSent,
  onCodeActivity,
}: {
  jobId: string;
  /** The ADE Cloud computer the launch made. */
  instanceId: string | null;
  className?: string;
  /** The Send button's own look: the provider's, inside its card. */
  sendClassName?: string;
  /** The computer took the code (the caller reads the launch again). */
  onSent?: (outcome: CloudSignInCodeSent) => void;
  /** Reports whether the person has pasted/typed or sent a code for this sign-in step. */
  onCodeActivity?: (active: boolean) => void;
}) {
  const streamerMode = useStreamerMode();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<CloudSignInCodeSent | null>(null);

  const send = async () => {
    const code = value.trim();
    if (!code || busy) return;
    setBusy(true);
    setError(null);
    try {
      const sendCode = window.ade?.cloud?.sendLaunchSignInCode;
      if (!sendCode || !instanceId) throw new Error(notReady);
      const answer = await sendCode({ instanceId, jobId, code });
      if (answer.state === "failed" || answer.verdict === "refused") {
        setError(answer.reason ?? refused);
        onCodeActivity?.(false);
        return;
      }
      setValue("");
      const outcome = answer.state === "done" || answer.verdict === "accepted" ? "accepted" : "pending";
      setSent(outcome);
      onCodeActivity?.(true);
      onSent?.(outcome);
    } catch (cause) {
      setError(extractError(cause));
      onCodeActivity?.(false);
    } finally {
      setBusy(false);
    }
  };

  // The field stays: the sign-in can ask for another code on the same job.
  return (
    <div className={className}>
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="kit-input"
          data-size="sm"
          style={{ flex: "1 1 200px" }}
          autoComplete="off"
          spellCheck={false}
          placeholder="Code from the sign-in page"
          aria-label="Code from the sign-in page"
          data-streamer-private=""
          value={value}
          disabled={busy}
          onChange={(event) => {
            const nextValue = event.target.value;
            setValue(nextValue);
            setSent(null);
            setError(null);
            onCodeActivity?.(nextValue.trim().length > 0);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") void send();
          }}
        />
        <button type="button" className={sendClassName} data-size="sm" disabled={busy || !value.trim()} onClick={() => void send()}>
          {busy ? "Checking…" : "Send code"}
        </button>
      </div>
      {busy ? (
        <p role="status" style={{ color: "var(--kit-text-2)", margin: "6px 0 0" }}>Checking the code…</p>
      ) : sent && !error ? (
        <p role="status" style={{ color: "var(--kit-text-2)", margin: "6px 0 0" }}>
          {sent === "accepted" ? "Code accepted. Starting the chat…" : "Code sent. The chat starts when the sign-in is done."}
        </p>
      ) : null}
      {error ? (
        <Banner
          layout="inline"
          style={{ marginTop: 6 }}
          model={{
            id: `cloud-sign-in-code-${jobId}`,
            tone: "error",
            title: "The sign-in didn't go through",
            // Providers can echo the submitted code. Keep the rejection local
            // even when streamer mode is off.
            report: false,
            detail: streamerMode && error !== notReady && error !== refused && !isCloudSignInRestart(error)
              ? "Check the code and try again."
              : error,
          }}
        />
      ) : null}
    </div>
  );
}

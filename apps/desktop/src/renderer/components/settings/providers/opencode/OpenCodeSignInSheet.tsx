/**
 * What an OpenCode sign-in shows inside a sign-in sheet, and the sheet itself
 * in the provider's own colors. `OAuthConnectModal` is this sheet alone;
 * `OpenCodeProviderDetailModal` runs the same sign-in in place, so there is
 * one sheet on screen and Cancel goes back to the provider.
 */
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { Globe } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import { openCodeOAuthUrlReturnsToLocalhost } from "../../../../../shared/opencodeOAuth";
import { isImeComposing } from "../../../../lib/imeComposition";
import { isWebClientMode } from "../../../../lib/webClientMode";
import type { DialogAction } from "../../../ui/dialog";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { formatSignInFailureReport } from "../providerDiagnosticsReport";
import {
  SignInAccountNote,
  SignInCodePanel,
  SignInFailure,
  SignInSheetDialog,
  SignInSteps,
  SignInSuccess,
  linkHost,
  signInMachineWords,
  signInPlace,
  useEnterOpensSignInPage,
} from "../signInSheetParts";
import { OpenCodePromptFields } from "./OpenCodePromptFields";
import { openCodeProviderBrand } from "./openCodeProviderBrand";
import type { OpenCodeSignIn } from "./useOpenCodeSignIn";
import "./openCodeAccounts.css";

/** The sheet of one provider inside OpenCode: its banner, a body that scrolls, the footer. */
export function OpenCodeSheet({
  providerId,
  providerName,
  title,
  place,
  viewKey,
  turn = false,
  status = null,
  actions,
  onClose,
  children,
}: {
  providerId: string;
  providerName: string;
  title: string;
  place: string;
  /** Changes with the view, so focus follows the content that took its place. */
  viewKey: string;
  turn?: boolean;
  /** The footer's line while something runs. */
  status?: string | null;
  actions: DialogAction[];
  onClose: () => void;
  children: ReactNode;
}) {
  const brand = useMemo(() => openCodeProviderBrand(providerId, providerName), [providerId, providerName]);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const shownKey = useRef(viewKey);
  useEffect(() => {
    if (shownKey.current === viewKey) return;
    shownKey.current = viewKey;
    const root = rootRef.current;
    const panel = root?.closest<HTMLElement>("[role='dialog']");
    // A part of the new view can have taken it already ("Open sign-in page").
    if (!root || !panel || (panel !== document.activeElement && panel.contains(document.activeElement))) return;
    (root.querySelector<HTMLElement>("[data-sheet-focus]") ?? panel).focus({ preventScroll: true });
    root.querySelector(".ade-sis-body")?.scrollTo({ top: 0 });
  }, [viewKey]);
  return (
    <SignInSheetDialog
      providerId={providerId}
      brand={brand}
      art={brand.artMark ? <span className="ade-oc-art" aria-hidden>{brand.artMark(148)}</span> : undefined}
      title={title}
      place={place}
      turn={turn}
      running={status !== null}
      closeLabel="Close"
      onClose={onClose}
      footerStatus={status}
      actions={actions}
      rootRef={rootRef}
    >
      {children}
    </SignInSheetDialog>
  );
}

/** "for OpenCode", and the computer when it is another one. */
export function useOpenCodePlace(): string {
  const { isThisMachine, machineName } = useSettingsMachineScope();
  const where = signInPlace(isThisMachine, machineName);
  return where ? `for OpenCode ${where}` : "for OpenCode";
}

/** The footer of a sign-in: its line, and what the person can do now. */
export function openCodeSignInFooter(
  signIn: OpenCodeSignIn,
  { back, onBack }: { back: string; onBack: () => void },
): { status: string | null; actions: DialogAction[] } {
  switch (signIn.stage) {
    case "form":
      return {
        status: null,
        actions: [
          { label: back, onClick: onBack, variant: "secondary" },
          { label: "Continue", onClick: signIn.submit, disabled: !signIn.canContinue, variant: "solid" },
        ],
      };
    case "starting":
      return { status: "Starting the sign-in…", actions: [{ label: "Cancel", onClick: onBack, variant: "secondary" }] };
    case "waiting":
      return { status: "Waiting for you to approve in the browser", actions: [{ label: "Cancel", onClick: onBack, variant: "secondary" }] };
    case "failed":
      return {
        status: null,
        actions: [
          { label: back, onClick: onBack, variant: "secondary" },
          { label: "Try again", onClick: signIn.tryAgain, variant: "solid" },
        ],
      };
    case "done":
      return { status: null, actions: [{ label: "Done", onClick: onBack, variant: "solid" }] };
    default:
      return { status: null, actions: [] };
  }
}

export function OpenCodeSignInBody({ signIn }: { signIn: OpenCodeSignIn }) {
  const { isThisMachine, machineName } = useSettingsMachineScope();
  const { stage, page, failure, target } = signIn;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const pageUrl = stage === "waiting" ? page?.url ?? null : null;
  useEnterOpensSignInPage(rootRef, pageUrl, page?.code ?? null, signIn.openPage);
  const running = stage === "starting" || stage === "waiting";
  const host = linkHost(page?.url ?? null);
  const web = isWebClientMode();
  const other = signIn.browser === "ade-browser" ? "system" : "ade-browser";

  const hint = !page ? null : (
    <>
      {signIn.browser === "copy"
        ? "The link is copied. Open it in the browser you want to use."
        : host ? `${host} is open in ${signIn.browser === "ade-browser" ? `the ${BRAND.NAME} browser` : "your browser"}.` : null}
      {page.code ? " Check that the page shows this code, then approve." : null}
      {!page.code && !isThisMachine && page.url && openCodeOAuthUrlReturnsToLocalhost(page.url)
        ? ` Approve it here; ${BRAND.NAME} passes the answer on to ${machineName}.`
        : null}
    </>
  );

  return (
    <div className="ade-oc-flow" ref={rootRef}>
      {stage === "form" ? (
        <form
          className="ade-sif"
          onSubmit={(event) => {
            event.preventDefault();
            signIn.submit();
          }}
          onKeyDown={(event) => {
            // Enter that ends an IME word is not a submit.
            if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
          }}
        >
          <OpenCodePromptFields prompts={signIn.prompts} answers={signIn.answers} onAnswer={signIn.answer} />
          {/* The sheet's footer has the button; this one makes Enter submit. */}
          <button type="submit" className="ade-sis-sr-only" tabIndex={-1} aria-hidden disabled={!signIn.canContinue}>Continue</button>
        </form>
      ) : null}
      {running ? <SignInAccountNote providerLabel={target.providerName} expectedAccount={null} /> : null}
      {running || stage === "done" ? (
        <SignInSteps stage={stage === "done" ? "done" : stage === "waiting" ? "waiting" : "starting"} startHint="Getting OpenCode ready…">
          <SignInCodePanel
            url={page?.url ?? null}
            deviceCode={page?.code ?? null}
            open={signIn.openPage}
            openLabel={signIn.browser === "copy" ? "Open sign-in page" : "Open again"}
            focusOpen
            hint={hint}
            moreActions={web ? null : (
              <button type="button" className="ade-sis-button" onClick={() => signIn.openPageIn(other)}>
                <Globe size={13} /> {other === "ade-browser" ? `Open in ${BRAND.NAME}` : "Open in your browser"}
              </button>
            )}
          />
          {!page?.url && !page?.code && page?.instructions ? <span className="ade-sis-hint">{page.instructions}</span> : null}
        </SignInSteps>
      ) : null}
      {stage === "done" ? (
        <SignInSuccess
          account={null}
          providerLabel={target.providerName}
          detail={`OpenCode on ${signInMachineWords(isThisMachine, machineName)} uses it from now on.`}
        />
      ) : null}
      {stage === "failed" && failure ? (
        <SignInFailure
          title={failure.title}
          detail={failure.detail}
          tone={failure.stopped ? "neutral" : "crit"}
          report={failure.stopped ? null : formatSignInFailureReport({
            provider: `opencode/${target.providerId}`,
            providerLabel: `OpenCode: ${target.providerName}`,
            place: isThisMachine ? "this computer" : "another computer",
            stage: page?.url ? "after the sign-in page opened" : "before the sign-in page opened",
            title: failure.title,
            detail: failure.detail,
            output: page?.instructions ?? null,
            secrets: [page?.code, page?.url],
          })}
        />
      ) : null}
    </div>
  );
}

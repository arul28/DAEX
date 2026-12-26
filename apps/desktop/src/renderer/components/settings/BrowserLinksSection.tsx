import { useEffect, useRef, useState } from "react";

import type { BrowserLinkOpenMode } from "../../../shared/types";
import { modifierKeyLabel } from "../../lib/platform";
import { refreshLinkOpenMode, setLinkOpenMode } from "../../lib/openExternal";
import { BrowserArt } from "./art/BrowserArt";
import { SavedFlash, SettingsLead, SettingsSegmented, useSavedFlash } from "./primitives";
import { saveProjectLocalConfig } from "../../lib/projectLocalConfig";
import { useThisComputerCopyPin } from "../../state/repositoryScope";
import { plainErrorText } from "../../lib/plainError";
import { BRAND } from "../../../shared/brand";

const OPTIONS: ReadonlyArray<{ value: BrowserLinkOpenMode; label: string }> = [
  { value: "in-app", label: BRAND.NAME },
  { value: "external", label: "Your browser" },
];

/**
 * Where links clicked inside ADE open.
 *
 * Machine-local (`local.yaml`): which browser a link lands in is a
 * property of the machine you are sitting at, not of the repository, so this
 * never travels to a teammate. It is read from and saved to this computer's
 * copy of the project.
 */
export function BrowserLinksLead() {
  const pin = useThisComputerCopyPin();
  const pinKey = pin?.key ?? null;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const [mode, setMode] = useState<BrowserLinkOpenMode>("in-app");
  const [busy, setBusy] = useState(false);
  const flash = useSavedFlash();

  useEffect(() => {
    const activePin = pinRef.current;
    if (!pinKey || !activePin) return undefined;
    let cancelled = false;
    // Optional: the browser-mock and hosted-web renderers reach this component
    // without an Electron config bridge, and an unreadable preference should
    // show the default rather than throw during mount.
    window.ade?.projectConfig
      ?.get(activePin)
      .then((snapshot) => {
        if (cancelled) return;
        setMode(snapshot.effective.browser?.linkOpenMode ?? "in-app");
      })
      .catch(() => {
        // An unreadable config leaves the in-app default showing, which is what
        // the link router falls back to as well — the two stay in agreement.
      });
    return () => {
      cancelled = true;
    };
  }, [pinKey]);

  const handleChange = async (next: BrowserLinkOpenMode) => {
    const previous = mode;
    setMode(next);
    setBusy(true);
    try {
      await saveProjectLocalConfig((snapshot) => ({
        ...snapshot.local,
        browser: { ...(snapshot.local.browser ?? {}), linkOpenMode: next },
      }), pin);
      // Push it into the link router now rather than waiting for a reload:
      // the next click has to obey the choice that was just made.
      setLinkOpenMode(next);
      void refreshLinkOpenMode(true);
      flash.flash();
    } catch (error) {
      setMode(previous);
      flash.fail(plainErrorText(error, `${BRAND.NAME} couldn't save the link setting.`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div id="link-open-mode" data-settings-anchor="link-open-mode">
      <SettingsLead
        window={<BrowserArt inApp={mode === "in-app"} />}
        fact={mode === "in-app" ? `Links open in ${BRAND.NAME}` : "Links open in your browser"}
        sub={`${modifierKeyLabel}-click always opens your browser. Shift-click always opens ${BRAND.NAME}.`}
        action={(
          <>
            <SavedFlash state={flash.state} />
            <SettingsSegmented
              ariaLabel="Open links in"
              value={mode}
              options={OPTIONS}
              disabled={busy || !pin}
              onChange={(next) => void handleChange(next)}
            />
          </>
        )}
      >
        {pin ? null : <div className="ade-lead-sub">Open a project on this computer to change this.</div>}
      </SettingsLead>
    </div>
  );
}

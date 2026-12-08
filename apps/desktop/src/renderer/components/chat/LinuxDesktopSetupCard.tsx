import { useState } from "react";
import { Monitor } from "@phosphor-icons/react";

import { BRAND } from "../../../shared/brand";
import {
  LINUX_DESKTOP_ENCODER_REQUIREMENT,
  type DesktopSetupResult,
  type LinuxDesktopHostFacts,
  type LinuxDesktopSetupResult,
} from "../../../shared/types/macDesktop";
import type { OpenProjectBinding } from "../../../shared/types";
import { CopyableCommand } from "../settings/providers/providerUi";
import { WORK_TOOL_PRIMARY_BUTTON } from "../terminals/workToolChrome";
import { MAC_DESKTOP_SECONDARY_BUTTON, MacDesktopStateCard } from "./MacDesktopStateCard";

/** A Linux screen still needs something an install can add: packages, or a browser. */
export function linuxScreenSetupNeeded(facts: LinuxDesktopHostFacts | null | undefined): boolean {
  if (!facts) return false;
  return facts.browserMissing === true || facts.missing.some((name) => name !== LINUX_DESKTOP_ENCODER_REQUIREMENT);
}

/** Both arms carry `needsUser`; only the Linux one says whether it `installed`. */
function isLinuxResult(result: DesktopSetupResult | null | undefined): result is LinuxDesktopSetupResult {
  return Boolean(result && typeof result === "object" && "installed" in result);
}

/**
 * A Linux computer whose lane screen is not set up yet: one button installs
 * what it needs (a virtual display, a window manager, the accessibility bus,
 * ffmpeg and a browser), then the screen starts. Before this card, Start
 * failed with "Run: ade screen setup", a step only a terminal on that computer
 * could take. When the computer's sudo needs a password, the card gives the
 * one command to run there and a Copy button.
 */
export function LinuxDesktopSetupCard({
  facts,
  runtimePin,
  onReady,
}: {
  facts: LinuxDesktopHostFacts;
  runtimePin: OpenProjectBinding | null;
  /** Read the status again and start the screen. */
  onReady: () => void;
}) {
  const api = window.ade.macDesktop;
  const canSetup = api.supportsSetup ? api.supportsSetup(runtimePin) : true;
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<LinuxDesktopSetupResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  // A setup reply's own command (or none) wins over the facts read before it ran.
  const command = result ? result.command : facts.installCommand;
  const needsTerminal = !canSetup || result?.needsUser === true;
  const what = facts.browserMissing ? "a virtual display and a browser" : "a virtual display";

  const runSetup = async () => {
    setBusy(true);
    setFailure(null);
    try {
      const reply = await api.setupWindows({ allowPrompt: true }, runtimePin);
      if (!isLinuxResult(reply)) {
        setFailure("This computer did not answer the setup. Try again.");
        return;
      }
      setResult(reply);
      if (reply.installed) onReady();
      else if (!reply.needsUser) setFailure(reply.message);
    } catch (caught) {
      setFailure(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  if (busy) {
    return (
      <MacDesktopStateCard
        testId="linux-desktop-setting-up"
        tone="busy"
        title="Setting up this screen…"
        detail={`Installing ${what}. This takes a minute or two.`}
      />
    );
  }

  if (needsTerminal) {
    return (
      <MacDesktopStateCard
        testId="linux-desktop-setup-command"
        tone="idle"
        title="Set up this screen"
        detail={result?.needsUser && !command
          // No command to give (no package manager, an encoder ffmpeg lacks): the reason itself.
          ? result.message
          : canSetup
            ? `${BRAND.NAME} can't install ${what} by itself on this computer. Run this once on that computer:`
            : `This computer needs ${what}. Run this once on that computer:`}
        actions={(
          <button type="button" data-testid="linux-desktop-setup-check" className={MAC_DESKTOP_SECONDARY_BUTTON} onClick={onReady}>
            Check again
          </button>
        )}
      >
        {command ? <CopyableCommand command={command} /> : null}
      </MacDesktopStateCard>
    );
  }

  return (
    <MacDesktopStateCard
      testId="linux-desktop-setup"
      tone={failure ? "error" : "idle"}
      title={failure ? "Setup didn't finish" : "Set up this screen"}
      detail={failure ?? `This Linux computer needs ${what} before apps can open here. ${BRAND.NAME} installs them for you.`}
      actions={(
        <button type="button" data-testid="linux-desktop-setup-run" className={WORK_TOOL_PRIMARY_BUTTON} onClick={() => void runSetup()}>
          <Monitor size={14} />
          {failure ? "Try again" : "Set up"}
        </button>
      )}
    />
  );
}

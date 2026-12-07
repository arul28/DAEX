import { useState } from "react";
import { Copy, Monitor } from "@phosphor-icons/react";

import { BRAND } from "../../../shared/brand";
import {
  LINUX_DESKTOP_ENCODER_REQUIREMENT,
  type DesktopSetupResult,
  type LinuxDesktopHostFacts,
  type LinuxDesktopSetupResult,
} from "../../../shared/types/macDesktop";
import type { OpenProjectBinding } from "../../../shared/types";
import { WORK_TOOL_PRIMARY_BUTTON } from "../terminals/workToolChrome";
import { MAC_DESKTOP_SECONDARY_BUTTON, MacDesktopStateCard } from "./MacDesktopStateCard";

/** The packages a Linux screen still needs that an install can add. */
export function linuxScreenSetupNeeded(facts: LinuxDesktopHostFacts | null | undefined): boolean {
  return Boolean(facts?.missing.some((name) => name !== LINUX_DESKTOP_ENCODER_REQUIREMENT));
}

type MacDesktopSetupApi = {
  setupWindows: (args: { allowPrompt: boolean }, pin?: OpenProjectBinding | null) => Promise<DesktopSetupResult>;
  /** Web only: the host serves `macDesktop.setup`. The desktop always can. */
  supportsSetup?: (pin?: OpenProjectBinding | null) => boolean;
};

function isLinuxResult(result: DesktopSetupResult | null | undefined): result is LinuxDesktopSetupResult {
  return Boolean(result && typeof result === "object" && "needsUser" in result);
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
  const api = window.ade.macDesktop as unknown as MacDesktopSetupApi;
  const canSetup = typeof api.supportsSetup === "function" ? api.supportsSetup(runtimePin) : true;
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<LinuxDesktopSetupResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const command = result?.command ?? facts.installCommand;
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

  const copyCommand = async () => {
    if (!command) return;
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      setCopied(false);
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
        detail={canSetup
          ? `This computer's sudo needs a password, so ${BRAND.NAME} can't install ${what} by itself. Run this once on that computer:`
          : `This computer needs ${what}. Run this once on that computer:`}
        actions={(
          <>
            {command ? (
              <button type="button" data-testid="linux-desktop-setup-copy" className={WORK_TOOL_PRIMARY_BUTTON} onClick={() => void copyCommand()}>
                <Copy size={14} />
                {copied ? "Copied" : "Copy command"}
              </button>
            ) : null}
            <button type="button" data-testid="linux-desktop-setup-check" className={MAC_DESKTOP_SECONDARY_BUTTON} onClick={onReady}>
              Check again
            </button>
          </>
        )}
      >
        {command ? (
          <code className="block w-full select-all break-all rounded-[8px] bg-fg/[0.06] px-3 py-2 text-left font-mono text-[11px] leading-5 text-fg/85">
            {command}
          </code>
        ) : null}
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

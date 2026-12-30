/**
 * The top of OpenCode's page, on one computer or on DAEX Cloud: its three
 * plans, and the one button that connects the paid ones. The other model
 * providers inside OpenCode are the card below.
 */
import { CheckCircle, Stack } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import { Banner } from "../../../ui/notice/Banner";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { signInMachineWords } from "../signInSheetParts";
import "./openCodeAccounts.css";
import { ConnectOpenCodeButton } from "./openCodeConsoleKey";
import { consoleKeyNote, useConsoleKey } from "./useConsoleKey";
import type { OpenCodeAccountsState } from "./OpenCodeAccounts";

const PLANS = [
  { name: "Zen Free", line: "No sign-in" },
  { name: "Zen", line: "Pay as you go" },
  { name: "Go", line: "Subscription" },
] as const;

/** `where`: the place in a sentence. `oldSignIn`: a sign-in from before API keys is still saved there. */
export function OpenCodePlans({ where, cloud = false, oldSignIn = false }: { where: string; cloud?: boolean; oldSignIn?: boolean }) {
  const consoleKey = useConsoleKey({ cloud });
  const note = consoleKey.connected
    ? consoleKeyNote(consoleKey, where)
    : consoleKey.failed ? "Couldn't check if OpenCode is connected."
    : oldSignIn && consoleKey.settled ? "Your old OpenCode sign-in stopped working. Connect again to use Zen or Go." : null;
  // A plan with no models, or off by choice, is a fact and not a fault.
  const quiet = consoleKey.connected && consoleKey.opencode !== "elsewhere" && consoleKey["opencode-go"] !== "elsewhere";
  return (
    <section className="kit-card ade-oc-plans" aria-label="OpenCode plans">
      <header className="kit-card-head ade-oc-plans-head">
        <Stack size={14} aria-hidden />
        Plans
        <div>
          {consoleKey.connected ? <span className="ade-oc-connected"><CheckCircle size={14} weight="fill" aria-hidden /> Connected</span> : null}
          <ConnectOpenCodeButton consoleKey={consoleKey} />
        </div>
      </header>
      <dl>
        {PLANS.map(({ name, line }) => (
          <div key={name}><dt>{name}</dt><dd>{line}</dd></div>
        ))}
      </dl>
      {note ? <p className="ade-oc-plans-note" data-quiet={quiet} role="status">{note}</p> : null}
      <p className="ade-oc-plans-aside">{BRAND.NAME} Free Models are separate and need no sign-in.</p>
    </section>
  );
}

export function OpenCodeServices({ state }: { state: OpenCodeAccountsState }) {
  const { isThisMachine, machineName } = useSettingsMachineScope();
  const where = signInMachineWords(isThisMachine, machineName);
  return (
    <>
      <OpenCodePlans where={where} oldSignIn={state.legacyConsoleSignIn} />
      {state.error && !state.loading ? (
        <Banner layout="inline" model={{
          id: "opencode-accounts-read",
          tone: "warning",
          title: state.unsupported ? `Update ${BRAND.NAME} on ${where} to change its accounts.` : `Couldn't read the accounts on ${where}.`,
          actions: state.unsupported ? undefined : [{ label: "Try again", onClick: () => void state.reload(), variant: "secondary" }],
        }} />
      ) : null}
    </>
  );
}

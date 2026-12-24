import { useCallback, useState } from "react";
import { ArrowSquareOut, Copy, Plugs, SpinnerGap } from "@phosphor-icons/react";
import type { PendingInputRequest } from "../../../shared/types";
import { MCP_TRANSPORT_LABEL } from "../../../shared/mcpRegistry";
import { matchMcpCatalogue, mcpCatalogueEntry, type McpCatalogueEntry } from "../../../shared/mcpCatalogue";
import {
  MCP_SERVER_APPROVE_QUESTION_ID,
  MCP_SERVER_APPROVE_VALUE,
  mcpServerRequestAnswers,
  type McpServerRequestCard,
} from "../../../shared/mcpServerRequest";
import { ownQuestionValue } from "../../../shared/pendingInputAnswers";
import { providerDisplayName } from "../../../shared/pendingInputLabels";
import { navigateToAppTarget, openExternalUrl } from "../../lib/openExternal";
import { mcpCatalogueBrand } from "../settings/mcp/mcpCatalogueBrand";
import { mcpCatalogueSettingsEntryId } from "../settings/settingsManifest";
import { McpRunsLine } from "../settings/mcp/McpRunsLine";
import { ProviderLogo } from "../shared/ProviderLogos";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { chatSettingsMachineId } from "./chatDeeplinks";
import { CardError, CardFieldInput, CardReceipt, cardEscapeHandler, useCardAsker } from "./composerCardParts";
import { PromptCard, PromptCardChip, PromptCardFact, PromptCardReceiptMark, usePromptCardAsker } from "./PromptCard";
import { AppTile, McpTile, PlugArt } from "./promptCardArt";
import { BRAND } from "../../../shared/brand";

/**
 * The MCP server card.
 *
 * An agent runs `ade mcp servers add <name> --reason …`. The card takes the
 * composer's place, the way the connect card does: the server's name, how it
 * connects, and one line with exactly what will execute (the command line,
 * "Runs") or be reached (the URL, "Connects to"), so the person approves what
 * they can read. A server in ADE's catalogue wears its brand and names its
 * publisher; any other server is marked Custom.
 * Values go back only as answers to `isSecret` questions; the host on the
 * chat's machine saves the server to the account and the values to the
 * account vault before the card closes. A save that fails keeps the card open
 * with the reason.
 */

function toolList(providers: readonly string[]): string {
  const names = providers.map(providerDisplayName);
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The catalogue entry a card's server is: the one it was built from, or the one its URL or package matches. */
function cardCatalogueEntry(card: McpServerRequestCard): McpCatalogueEntry | null {
  return mcpCatalogueEntry(card.catalogueId) ?? matchMcpCatalogue(card.server);
}

/**
 * The agent-raised card, in the composer's place. Enter adds the server, Esc
 * says not now.
 */
export function McpServerRequestComposer({
  request,
  card,
  responding,
  error,
  onAdd,
  onDecline,
  chatProvider,
}: {
  request: PendingInputRequest;
  card: McpServerRequestCard;
  responding: boolean;
  /** Why the last answer did not save, from the host. */
  error: string | null;
  onAdd: (answers: Record<string, string>) => void;
  onDecline: () => void;
  /** The chat's provider: the agent that ran the command, which the card names. */
  chatProvider?: string | null;
}) {
  const { homePin } = useChatRuntimeScope();
  const { server } = card;
  const entry = cardCatalogueEntry(card);
  const brand = entry ? mcpCatalogueBrand(entry) : null;
  const asked = card.secrets.filter((secret) => !secret.copied);
  const copied = card.secrets.filter((secret) => secret.copied);
  const [values, setValues] = useState<Record<string, string>>({});
  // A catalogue server that signs in through the browser: ADE signs in first,
  // on this computer, into the account vault, then adds it. The server finds
  // its sign-in already there on every machine.
  const rawSignIn = window.ade?.mcpRegistry?.signIn;
  const signIn = isAdeAvailable(rawSignIn) ? rawSignIn : undefined;
  const signsIn = entry?.auth === "oauth" && server.transport !== "stdio" && Boolean(signIn);
  const [signingIn, setSigningIn] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);
  const busy = responding || signingIn;

  const add = useCallback(() => {
    if (busy) return;
    const answers: Record<string, string> = {};
    for (const secret of asked) answers[secret.questionId] = values[secret.questionId] ?? "";
    if (!signsIn || !signIn) {
      onAdd(mcpServerRequestAnswers(answers));
      return;
    }
    setSigningIn(true);
    setSignInError(null);
    void signIn({ server })
      .then((result) => {
        if (result.ok) onAdd(mcpServerRequestAnswers(answers));
        else if (!("cancelled" in result && result.cancelled)) setSignInError(result.message);
      })
      .catch((signInFailure: unknown) => setSignInError(signInFailure instanceof Error ? signInFailure.message : "The sign-in did not finish."))
      .finally(() => setSigningIn(false));
  }, [asked, busy, onAdd, server, signIn, signsIn, values]);

  const cancelSignIn = useCallback(() => {
    void window.ade?.mcpRegistry?.cancelSignIn({ server: server.name });
  }, [server.name]);

  // A quick setup under its own name opens its add dialog; any other server
  // (a second `posthog-2` included), the MCP servers page of the machine that
  // runs this chat.
  const settingsEntryId = entry && !entry.native && server.name === entry.id ? mcpCatalogueSettingsEntryId(entry.id) : "mcp.servers";
  const openSettings = useCallback(() => {
    navigateToAppTarget({ kind: "settings", entryId: settingsEntryId, machineId: chatSettingsMachineId({ pin: homePin }) });
  }, [homePin, settingsEntryId]);

  const onKeyDown = cardEscapeHandler({ signingIn, cancelSignIn, responding, onDecline });

  const { family } = useCardAsker(request.source, chatProvider);
  const asker = usePromptCardAsker(family);
  // A second PostHog (`posthog-2`) says so, so it does not read as a duplicate.
  const title = entry ? (server.name === entry.id ? entry.name : `${entry.name} (${server.name})`) : server.name;
  const savedTitle = `Saved to your account, on all your machines.${card.secrets.length ? " Values are never shown to the agent." : ""}`;
  const shownError = signInError ?? error;
  // The catalogue's name for a value ("API key"); otherwise the variable or header name.
  const secretLabel = (name: string) => entry?.secrets?.find((candidate) => candidate.name === name)?.label ?? name;

  const decline = () => {
    if (signingIn) cancelSignIn();
    onDecline();
  };
  return (
    <PromptCard
      testId="mcp-server-composer"
      label={`${asker.name} asks to add the MCP server ${server.name}`}
      asker={asker}
      question={entry ? `Add ${title}?` : <>Add <code>{title}</code>?</>}
      art={<PlugArt app={entry
        ? <McpTile entry={entry} size={56} />
        : <AppTile size={56} background="#fff" color="#3f3f46"><Plugs size={32} weight="duotone" /></AppTile>} />}
      sky="60% 35%"
      chips={(
        <>
          {entry ? (
            <PromptCardChip title={`${entry.publisher}'s own server, set up by ${BRAND.NAME}.`} testId="mcp-server-publisher">By {entry.publisher}</PromptCardChip>
          ) : (
            <PromptCardChip title={`A server ${BRAND.NAME} has no setup for. Check what it runs before you add it.`} testId="mcp-server-custom">Custom</PromptCardChip>
          )}
          <PromptCardChip testId="mcp-server-transport">{MCP_TRANSPORT_LABEL[server.transport]}</PromptCardChip>
        </>
      )}
      onOpenSettings={openSettings}
      settingsTestId="mcp-server-settings"
      onClose={decline}
      closeTestId="mcp-server-decline"
      closeDisabled={responding}
      rootProps={{ "data-server": server.name, "data-catalogue": entry?.id }}
      onKeyDown={onKeyDown}
    >
      {card.reason ? <PromptCardFact>{card.reason}</PromptCardFact> : null}
      <McpRunsLine server={server} line={card.runs}>
        {card.source === "imported" && card.providers.length ? (
          <span className="ade-pc-from" title={`In ${toolList(card.providers)}'s settings on this computer`}>
            {card.providers.slice(0, 3).map((provider) => <ProviderLogo key={provider} family={provider} size={13} />)}
          </span>
        ) : null}
      </McpRunsLine>
      {asked.length || copied.length ? (
        <div className="ade-pc-row" data-fields={asked.length}>
          {asked.length ? (
            <span className="ade-icc-fields" title={savedTitle}>
              {asked.map((secret, index) => (
                <CardFieldInput
                  key={secret.questionId}
                  kind="secret"
                  label={secretLabel(secret.name)}
                  placeholder={secretLabel(secret.name)}
                  title={`${secret.name} (${secret.field === "env" ? "env variable" : "header"})`}
                  value={values[secret.questionId] ?? ""}
                  onChange={(next) => setValues((prev) => ({ ...prev, [secret.questionId]: next }))}
                  onSubmit={add}
                  disabled={busy}
                  autoFocus={index === 0}
                  testId={`mcp-server-field-${secret.questionId}`}
                />
              ))}
            </span>
          ) : null}
          {copied.length ? (
            <PromptCardChip title={`Copied from ${card.providers.length ? toolList(card.providers) : "the other tool"}'s settings into your account vault.`}>
              <Copy size={11} weight="bold" aria-hidden /> {copied.map((secret) => secret.name).join(", ")} copied
            </PromptCardChip>
          ) : null}
        </div>
      ) : null}
      <div className="ade-pc-actions">
        <button
          type="button"
          className="ade-pc-btn"
          data-kind="primary"
          disabled={busy}
          autoFocus={!asked.length}
          title={savedTitle}
          data-testid="mcp-server-add"
          onClick={add}
        >
          {busy ? (
            <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" />
          ) : signsIn && brand ? (
            <span className="ade-icc-primary-mark" aria-hidden>{brand.logo.mark(14)}</span>
          ) : null}
          {signingIn ? "Waiting for the browser…" : responding ? "Adding…" : signsIn ? `Continue with ${entry?.name ?? title}` : "Add server"}
        </button>
        {signingIn ? (
          <button type="button" className="ade-pc-btn" data-kind="quiet" onClick={cancelSignIn}>Cancel</button>
        ) : (
          <button type="button" className="ade-pc-btn" disabled={busy} onClick={decline}>Not now</button>
        )}
        {asked.length && entry?.tokenUrl ? (
          <button type="button" className="ade-icc-link ade-pc-push" onClick={() => openExternalUrl(entry.tokenUrl)}>
            Get a key
            <ArrowSquareOut size={11} weight="bold" aria-hidden />
          </button>
        ) : null}
      </div>
      {shownError ? <CardError id="mcp-server-error" message={shownError} /> : null}
    </PromptCard>
  );
}

/**
 * The transcript record: one line while the card waits, then the receipt.
 * Built from the definition and the approval alone; no value reached the event.
 */
export function McpServerRequestReceipt({
  card,
  resolution,
  answers,
}: {
  card: McpServerRequestCard;
  resolution: "accepted" | "declined" | "cancelled" | null;
  answers?: Record<string, string | string[]> | undefined;
}) {
  const entry = cardCatalogueEntry(card);
  const brand = entry ? mcpCatalogueBrand(entry) : null;
  const logo = <PromptCardReceiptMark>{entry ? <McpTile entry={entry} size={14} /> : <Plugs size={11} weight="fill" />}</PromptCardReceiptMark>;
  if (resolution === null) {
    return <CardReceipt testId="mcp-server-receipt-open" logo={logo} state="open" before="Add MCP server " name={card.server.name} />;
  }
  const raw = ownQuestionValue(answers, MCP_SERVER_APPROVE_QUESTION_ID);
  const approval = Array.isArray(raw) ? raw[0] : raw;
  // The host adds the server only on the approve answer; a client can pick
  // "Not now", or answer nothing, and still accept.
  const added = resolution === "accepted" && approval === MCP_SERVER_APPROVE_VALUE;
  const text = added
    ? "added to your MCP servers · on all your machines"
    : resolution === "cancelled" ? "· closed before it was answered" : "· not now";
  return (
    <CardReceipt
      testId="mcp-server-receipt"
      logo={logo}
      state={added ? "done" : "not-done"}
      name={card.server.name}
      after={text}
      sub={<span className="font-mono">{card.runs}</span>}
    />
  );
}

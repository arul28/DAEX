import { mcpLocalAddressHint } from "../settings/mcp/mcpChatsPickUp";
import { useCallback, useState } from "react";
import { ArrowSquareOut, Copy, Plugs, SpinnerGap } from "@phosphor-icons/react";
import type { PendingInputRequest } from "../../../shared/types";
import { dismissToast, showToast } from "../app/toast/toastStore";
import { signInToMcpServer } from "../settings/mcp/mcpSignIn";
import { MCP_TRANSPORT_LABEL } from "../../../shared/mcpRegistry";
import { matchMcpCatalogue, mcpCatalogueEntry, type McpCatalogueEntry } from "../../../shared/mcpCatalogue";
import {
  MCP_SERVER_COMPUTER_QUESTION_ID,
  MCP_SERVER_PROJECT_QUESTION_ID,
  mcpCardChoices,
  MCP_SERVER_APPROVE_QUESTION_ID,
  MCP_SERVER_APPROVE_VALUE,
  mcpServerRequestAnswers,
  type McpServerRequestCard,
} from "../../../shared/mcpServerRequest";
import { captureProblem } from "../../../shared/sentry/capture";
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
  onAdd: (answers: Record<string, string>) => void | Promise<boolean>;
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
  const access = card.access;
  const choices = access ? mcpCardChoices(access) : null;
  const [projects, setProjects] = useState(() => choices?.projects[0]?.value ?? "all");
  const [computers, setComputers] = useState("everywhere");
  const [confirmOverlap, setConfirmOverlap] = useState(false);
  const needsConfirmation = access?.additional && projects === "all" && !confirmOverlap;
  const signsIn = Boolean(entry?.auth === "oauth" && server.connectionId
    && !server.headerNames.length && isAdeAvailable(window.ade?.mcpRegistry?.signIn));
  const busy = responding;
  const add = useCallback(() => {
    if (busy || needsConfirmation) return;
    const answers: Record<string, string> = {};
    if (access) {
      answers[MCP_SERVER_PROJECT_QUESTION_ID] = projects;
      answers[MCP_SERVER_COMPUTER_QUESTION_ID] = computers;
    }
    for (const secret of asked) answers[secret.questionId] = values[secret.questionId] ?? "";
    // The chat host first commits the approved connection and its scope. Only
    // then may this computer sign in to that exact registration. A failed
    // handshake leaves an actionable saved connection, never another account.
    const accepted = onAdd(mcpServerRequestAnswers(answers));
    if (!signsIn || !accepted) return;
    void accepted.then(async (ok) => {
      if (!ok) return;
      const name = server.label || server.name;
      let cancelled = false;
      const cancel = () => {
        cancelled = true;
        void window.ade?.mcpRegistry?.cancelSignIn({ server: server.name });
      };
      const id = showToast({
        title: `Finish signing in to ${name}`, message: "Waiting for your browser…", durationMs: 0,
        actions: [{ label: "Cancel sign-in", onClick: cancel }], onClose: cancel,
      });
      try {
        // Pull the saved definition when the chat is running on another host.
        if (homePin?.kind === "remote") await window.ade.accountSettings?.sync();
        if (cancelled) return;
        const result = await signInToMcpServer(server);
        if (result.ok) showToast({ tone: "success", title: `Signed in to ${name}`, message: "This chat gets the tools on your next message." });
        else if (!result.cancelled) showToast({ tone: "error", title: `Finish connecting ${name} in Integrations`, message: result.message });
      } finally {
        dismissToast(id);
      }
    }).catch(() => {
      captureProblem("mcp_card_sign_in_failed", { fingerprint: ["mcp_registry", "card_sign_in"] });
      showToast({ tone: "error", title: "Check the connection in Integrations", message: "Sign-in did not finish." });
    });
  }, [access, asked, busy, computers, homePin?.kind, needsConfirmation, onAdd, projects, server, signsIn, values]);

  // A quick setup under its own name opens its add dialog; any other server
  // (a second `posthog-2` included), the MCP servers page of the machine that
  // runs this chat.
  const settingsEntryId = entry && !entry.native && server.name === entry.id ? mcpCatalogueSettingsEntryId(entry.id) : "mcp.servers";
  const openSettings = useCallback(() => {
    navigateToAppTarget({ kind: "settings", entryId: settingsEntryId, machineId: chatSettingsMachineId({ pin: homePin }) });
  }, [homePin, settingsEntryId]);

  const onKeyDown = cardEscapeHandler({ responding, onDecline });

  const { family } = useCardAsker(request.source, chatProvider);
  const asker = usePromptCardAsker(family);
  // A second PostHog (`posthog-2`) says so, so it does not read as a duplicate.
  const title = entry ? (server.label ? `${entry.name} · ${server.label}` : entry.name) : server.label || server.name;
  const savedTitle = `Saved to your account.${card.secrets.length ? " Values are never shown to the agent." : ""}`;
  const shownError = error;
  // The catalogue's name for a value ("API key"); otherwise the variable or header name.
  const secretLabel = (name: string) => entry?.secrets?.find((candidate) => candidate.name === name)?.label ?? name;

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
      onClose={onDecline}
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
      {mcpLocalAddressHint(server.url) ? <PromptCardFact>{mcpLocalAddressHint(server.url)}</PromptCardFact> : null}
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
      {asked.length ? (
        <PromptCardFact>You can add a missing value later in Settings. Agents can't use this server until every value is saved.</PromptCardFact>
      ) : null}
      {access && choices ? (
        <details className="ade-pc-mcp-access" open={access.additional || access.restricted}>
          <summary>
            {choices.projects.find((option) => option.value === projects)?.label} · {choices.computers.find((option) => option.value === computers)?.label}
            <span>Change access</span>
          </summary>
          <div>
            <label>Projects
              <select value={projects} disabled={busy} onChange={(event) => { setProjects(event.target.value); setConfirmOverlap(false); }}>
                {choices.projects.map((option) => <option value={option.value} key={option.value}>{option.label}</option>)}
              </select>
            </label>
            <label>Computers
              <select value={computers} disabled={busy} onChange={(event) => setComputers(event.target.value)}>
                {choices.computers.map((option) => <option value={option.value} key={option.value}>{option.label}</option>)}
              </select>
            </label>
          </div>
          <p>Credentials sync to allowed computers. All includes future projects and computers, subject to project choices.</p>
          {access.restricted && projects === "all" ? (
            <p>This project restricts shared connections. Choose this project to use the new account here.</p>
          ) : null}
          {access.additional && projects === "all" ? (
            <label><input type="checkbox" checked={confirmOverlap} disabled={busy}
              onChange={(event) => setConfirmOverlap(event.target.checked)} /> Allow multiple accounts where access overlaps.</label>
          ) : null}
        </details>
      ) : <PromptCardFact>All projects · All computers and {BRAND.CLOUD_NAME}</PromptCardFact>}
      {needsConfirmation ? (
        <PromptCardFact>To add this account, allow multiple accounts or choose this project under Change access.</PromptCardFact>
      ) : null}
      <div className="ade-pc-actions">
        <button
          type="button"
          className="ade-pc-btn"
          data-kind="primary"
          disabled={busy || Boolean(needsConfirmation)}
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
          {responding ? "Adding…" : signsIn ? `Continue with ${entry?.name ?? title}` : "Add server"}
        </button>
        <button type="button" className="ade-pc-btn" disabled={busy} onClick={onDecline}>Not now</button>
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
    ? "added to your MCP connections"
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

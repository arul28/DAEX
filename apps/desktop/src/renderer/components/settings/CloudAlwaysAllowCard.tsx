import { useCallback, useEffect, useRef, useState } from "react";
import { ChatCircle, GitBranch, Globe, Robot, Trash } from "@phosphor-icons/react";
import {
  describeCloudAlwaysAllowRule,
  normalizeCloudAlwaysAllowRules,
  type CloudAgentAlwaysAllowRule,
} from "../../../shared/adeCloud";
import { Banner } from "../ui/notice";
import { ipcErrorMessage } from "../../lib/format";
import { adeCloudAccountCallFn, runAccountCall } from "../../lib/adeCloudAccountRead";
import { isWebClientMode } from "../../lib/webClientMode";
import { captureError } from "../../../shared/sentry/capture";
import { parseCodedErrorMessage } from "../../../shared/codedError";
import { BRAND } from "../../../shared/brand";

const CARD_TITLE = "Always allowed to start";

/** A save that named an older revision: another device saved first. */
const LIST_CHANGED_SENTENCE = `Your list changed on another device. ${BRAND.NAME} loaded the new one.`;

class ListRouteMissing extends Error {}
/** The account answered with its own sentence (a refusal, a conflict): news for the person, not an ADE bug. */
class ListRefused extends Error {}

/** What the card shows under the list; `refused` carries no Report. */
type ListNotice = { text: string; refused: boolean };

/** The account's answer that is not the list: its own sentence for a 4xx, else an ADE failure (5xx, no answer). */
function accountFailure(answer: { status: number; message: string }): Error {
  if (answer.status === 404) return new ListRouteMissing(answer.message);
  return answer.status >= 400 && answer.status < 500 ? new ListRefused(answer.message) : new Error(answer.message);
}

/**
 * A failed read or save as the card's notice. The web path throws
 * `ListRefused`; this desktop's main process sends the server's refusal as
 * a `limits_refused` coded message, since IPC keeps only the message.
 */
function noticeOf(error: unknown, fallback: string): ListNotice {
  if (error instanceof ListRefused) return { text: error.message || fallback, refused: true };
  const coded = parseCodedErrorMessage(error);
  if (coded.code === "limits_refused") return { text: coded.message || fallback, refused: true };
  return { text: ipcErrorMessage(error) || fallback, refused: false };
}

function ruleIcon(rule: CloudAgentAlwaysAllowRule) {
  if (rule.scope === "all") return <Globe size={13} weight="regular" />;
  if (rule.scope === "project") return <GitBranch size={13} weight="regular" />;
  if (rule.scope === "scout") return <Robot size={13} weight="regular" />;
  return <ChatCircle size={13} weight="regular" />;
}

/**
 * Settings › ADE Cloud › Always allowed to start: the rules the person saved
 * on approval cards, each with Remove. Account-wide (the account vault), so it
 * asks this desktop's main process with no pin.
 */
export function CloudAlwaysAllowCard() {
  const bridge = window.ade.cloud;
  const [rules, setRules] = useState<CloudAgentAlwaysAllowRule[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ListNotice | null>(null);
  // The web app reads and saves the list in the account (`/cloud/limits`),
  // with no computer on. A server without the route (404) goes back to the
  // computer path, as before. The desktop's main process does the same itself.
  const [viaAccount, setViaAccount] = useState(() => isWebClientMode() && adeCloudAccountCallFn() !== null);
  // The revision the shown list came with: a save names it, so a save over
  // another device's newer one is refused instead of undoing it.
  const revisionRef = useRef<string | null>(null);

  const readAccount = useCallback(async (): Promise<CloudAgentAlwaysAllowRule[] | null> => {
    const answer = await runAccountCall({ call: "limits" });
    if (!answer) return null;
    if (!answer.ok) throw accountFailure(answer);
    if (!answer.result) throw new ListRouteMissing("limits route missing");
    revisionRef.current = answer.result.revision;
    return normalizeCloudAlwaysAllowRules(answer.result.limits.alwaysAllow);
  }, []);

  const readComputer = useCallback(async (): Promise<CloudAgentAlwaysAllowRule[] | null> => {
    const answer = await bridge?.getAgentLimits?.();
    return answer ? normalizeCloudAlwaysAllowRules(answer.alwaysAllow) : null;
  }, [bridge]);

  const load = useCallback(async () => {
    if (!viaAccount && !bridge?.getAgentLimits) return;
    try {
      const next = await (viaAccount ? readAccount() : readComputer());
      setRules(next);
      // No answer: no computer could read them (the web app with every computer offline, or an older ADE on it).
      setError(next
        ? null
        : {
            refused: true,
            text: viaAccount
              ? `${BRAND.NAME} couldn't read this list from your ${BRAND.NAME} account. Try again soon.`
              : `${BRAND.NAME} couldn't read this list. Connect a computer, or update ${BRAND.NAME} on it.`,
          });
    } catch (loadError) {
      if (loadError instanceof ListRouteMissing) {
        setViaAccount(false);
        return;
      }
      setError(noticeOf(loadError, "Couldn't read this list."));
    }
  }, [bridge, readAccount, readComputer, viaAccount]);

  const writeAccount = useCallback(async (next: CloudAgentAlwaysAllowRule[]): Promise<CloudAgentAlwaysAllowRule[] | null> => {
    const answer = await runAccountCall({ call: "saveLimits", update: { limits: { alwaysAllow: next }, ifRevision: revisionRef.current } });
    if (!answer) return null;
    if (!answer.ok) {
      if (answer.code === "limits_changed") {
        const fresh = await readAccount().catch((readError: unknown) => {
          captureError(readError, { level: "warning", handled: true, fingerprint: ["ade-cloud", "always-allow-reread-after-conflict"] });
          return null;
        });
        if (fresh) setRules(fresh);
        throw new ListRefused(LIST_CHANGED_SENTENCE);
      }
      throw accountFailure(answer);
    }
    if (!answer.result) throw new ListRouteMissing("limits route missing");
    revisionRef.current = answer.result.revision;
    return normalizeCloudAlwaysAllowRules(answer.result.limits.alwaysAllow);
  }, [readAccount]);

  const writeComputer = useCallback(async (next: CloudAgentAlwaysAllowRule[]): Promise<CloudAgentAlwaysAllowRule[] | null> => {
    const answer = await bridge?.setAgentLimits?.({ alwaysAllow: next });
    return answer ? normalizeCloudAlwaysAllowRules(answer.alwaysAllow) : null;
  }, [bridge]);

  useEffect(() => {
    void load();
    const off = bridge?.onStatusChanged?.(() => { void load(); });
    return () => off?.();
  }, [bridge, load]);

  if (!viaAccount && !(bridge?.getAgentLimits && bridge.setAgentLimits)) return null;

  const save = async (next: CloudAgentAlwaysAllowRule[]) => {
    setBusy(true);
    setError(null);
    try {
      let saved: CloudAgentAlwaysAllowRule[] | null;
      if (viaAccount) {
        try {
          saved = await writeAccount(next);
        } catch (writeError) {
          if (writeError instanceof ListRouteMissing && bridge?.setAgentLimits) {
            setViaAccount(false);
            saved = await writeComputer(next);
          } else {
            throw writeError;
          }
        }
      } else {
        saved = await writeComputer(next);
      }
      if (saved) setRules(saved);
    } catch (saveError) {
      setError(noticeOf(saveError, "Couldn't save that."));
    } finally {
      setBusy(false);
    }
  };

  const shown = rules ?? [];

  return (
    <section id="cloud-agent-limits" data-settings-anchor="cloud-agent-limits" className="kit-card adecd-card" aria-label={CARD_TITLE}>
      <header className="kit-card-head">
        <Robot size={14} />
        {CARD_TITLE}
      </header>
      <div className="kit-card-body adecd-always-block" data-testid="cloud-always-allow-section">
        <div className="adecd-always-head">
          <p className="adecd-lead">
            An agent asks you before it starts a new {BRAND.CLOUD_NAME} computer. If you picked an always-allow option on
            that card, it's here, and it starts without asking while you have credits.
          </p>
          {shown.length > 1 ? (
            <button
              type="button"
              className="kit-btn kit-btn-ghost adecd-always-clear"
              disabled={busy}
              data-testid="cloud-always-allow-clear"
              onClick={() => void save([])}
            >
              Remove all
            </button>
          ) : null}
        </div>
        {shown.length > 0 ? (
          <div className="kit-panel adecd-always-rows" role="list" aria-label={CARD_TITLE}>
            {shown.map((rule) => {
              const desc = describeCloudAlwaysAllowRule(rule);
              return (
                <div
                  key={rule.id}
                  role="listitem"
                  className="adecd-always-row"
                  data-testid={`cloud-always-allow-rule-${rule.id}`}
                >
                  <span className="adecd-always-icon" aria-hidden>{ruleIcon(rule)}</span>
                  <div className="adecd-always-text">
                    <span className="adecd-always-title">{desc.title}</span>
                    <span className="adecd-always-sub">{desc.subtitle}</span>
                  </div>
                  <span className="adecd-always-os" data-os={rule.os}>{desc.osLabel}</span>
                  <button
                    type="button"
                    className="kit-btn kit-btn-ghost adecd-always-remove"
                    disabled={busy}
                    aria-label={`Remove ${desc.title} (${desc.osLabel})`}
                    data-testid={`cloud-always-allow-remove-${rule.id}`}
                    onClick={() => void save(shown.filter((entry) => entry.id !== rule.id))}
                  >
                    <Trash size={12} weight="regular" />
                    Remove
                  </button>
                </div>
              );
            })}
          </div>
        ) : rules ? (
          <p className="adecd-always-empty" data-testid="cloud-always-allow-empty">
            Nothing here yet. Agents ask you first.
          </p>
        ) : null}
        {error ? (
          // A 409 means another device saved first and ADE loaded its list:
          // news. A refusal says the server's sentence. Neither is a bug, so
          // neither has Report; only a throw from ADE itself does.
          <Banner
            layout="inline"
            model={{
              id: "cloud-always-allow-error",
              tone: error.text === LIST_CHANGED_SENTENCE ? "info" : error.refused ? "warning" : "error",
              title: error.text,
              dismiss: { onDismiss: () => setError(null) },
              ...(error.refused ? { report: false as const } : {}),
            }}
          />
        ) : null}
      </div>
    </section>
  );
}

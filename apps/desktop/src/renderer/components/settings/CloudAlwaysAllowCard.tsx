import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChatCircle, GitBranch, Globe, Robot } from "@phosphor-icons/react";
import {
  CLOUD_ALWAYS_ALLOW_CHANGED_SENTENCE,
  CLOUD_ALWAYS_ALLOW_FULL_SENTENCE,
  CLOUD_ALWAYS_ALLOW_MAX_RULES,
  activeCloudAlwaysAllowRules,
  cloudAgentUseAnswerOf,
  describeCloudAlwaysAllowRule,
  isCloudAgentUseRule,
  withCloudAgentUseAnswer,
  type CloudAgentAlwaysAllowRule,
  type CloudAgentUseAnswer,
  type CloudAlwaysAllow,
} from "../../../shared/adeCloud";
import { CLOUD_USE_NO, CLOUD_USE_QUESTION, CLOUD_USE_YES } from "../../../shared/cloudLaneApprovalCard";
import { Banner } from "../ui/notice";
import { ipcErrorMessage } from "../../lib/format";
import { adeCloudAccountCallFn, runAccountCall } from "../../lib/adeCloudAccountRead";
import { isWebClientMode } from "../../lib/webClientMode";
import { captureError } from "../../../shared/sentry/capture";
import { parseCodedErrorMessage } from "../../../shared/codedError";
import { BRAND } from "../../../shared/brand";

/** The rules and the person's "no". A save names the last "no" it was made from. */
type Limits = Omit<CloudAlwaysAllow, "fallback">;

const ANSWERS: ReadonlyArray<{ value: CloudAgentUseAnswer; label: string }> = [
  { value: "yes", label: CLOUD_USE_YES },
  { value: "ask", label: "Ask me each time" },
  { value: "no", label: CLOUD_USE_NO },
];

/** Arrow keys go through the answers. They only move the focus: an answer is saved with Space, Enter or a click. */
function moveAnswerFocus(event: KeyboardEvent<HTMLElement>): void {
  const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
  if (!step) return;
  const radios = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
  const at = radios.findIndex((radio) => radio === document.activeElement);
  if (at < 0) return;
  event.preventDefault();
  radios[(at + step + radios.length) % radios.length]!.focus();
}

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
  if (rule.scope === "all") return <Globe size={14} />;
  if (rule.scope === "project") return <GitBranch size={14} />;
  if (rule.scope === "scout") return <Robot size={14} />;
  return <ChatCircle size={14} />;
}

/**
 * Settings › DAEX Cloud › Can agents use DAEX Cloud?: the account's one answer
 * for its Linux computers, then the narrower rules the person saved on
 * approval cards (a Mac, an iPhone, one project), each with Remove.
 * Account-wide (the account vault), so it asks this desktop's main process
 * with no pin.
 */
export function CloudAlwaysAllowCard() {
  const bridge = window.ade.cloud;
  const [limits, setLimits] = useState<Limits | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ListNotice | null>(null);
  // The web app reads and saves the list in the account (`/cloud/limits`),
  // with no computer on. A server without the route (404) goes back to the
  // computer path, as before. The desktop's main process does the same itself.
  const [viaAccount, setViaAccount] = useState(() => isWebClientMode() && adeCloudAccountCallFn() !== null);
  // The revision the shown list came with: a save names it, so a save over
  // another device's newer one is refused instead of undoing it.
  const revisionRef = useRef<string | null>(null);

  const readAccount = useCallback(async (): Promise<Limits | null> => {
    const answer = await runAccountCall({ call: "limits" });
    if (!answer) return null;
    if (!answer.ok) throw accountFailure(answer);
    if (!answer.result) throw new ListRouteMissing("limits route missing");
    // A server that predates the "no" can't say whether one is saved. A computer can.
    if (answer.result.limits.linuxRefusedAt === undefined) throw new ListRouteMissing("limits without the answer");
    revisionRef.current = answer.result.revision;
    return answer.result.limits;
  }, []);

  const readComputer = useCallback(async (): Promise<Limits | null> => {
    const next = await bridge?.getAgentLimits?.() ?? null;
    // An older DAEX on that computer can't say it either: no answer beats a wrong one.
    return next?.linuxRefusedAt === undefined ? null : next;
  }, [bridge]);

  const load = useCallback(async () => {
    if (!viaAccount && !bridge?.getAgentLimits) return;
    try {
      const next = await (viaAccount ? readAccount() : readComputer());
      setLimits(next);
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

  const writeAccount = useCallback(async (next: Limits): Promise<Limits | null> => {
    const answer = await runAccountCall({ call: "saveLimits", update: { limits: next, ifRevision: revisionRef.current } });
    if (!answer) return null;
    if (!answer.ok) {
      if (answer.code === "limits_changed") {
        const fresh = await readAccount().catch((readError: unknown) => {
          captureError(readError, { level: "warning", handled: true, fingerprint: ["ade-cloud", "always-allow-reread-after-conflict"] });
          return null;
        });
        if (fresh) setLimits(fresh);
        throw new ListRefused(CLOUD_ALWAYS_ALLOW_CHANGED_SENTENCE);
      }
      throw accountFailure(answer);
    }
    if (!answer.result) throw new ListRouteMissing("limits route missing");
    revisionRef.current = answer.result.revision;
    return answer.result.limits;
  }, [readAccount]);

  const writeComputer = useCallback(async (next: Limits, seen: Limits | null): Promise<Limits | null> => await bridge?.setAgentLimits?.(next, seen ?? undefined) ?? null, [bridge]);

  useEffect(() => {
    void load();
    const off = bridge?.onStatusChanged?.(() => { void load(); });
    return () => off?.();
  }, [bridge, load]);

  if (!viaAccount && !(bridge?.getAgentLimits && bridge.setAgentLimits)) return null;

  const save = async (next: Limits) => {
    if (next.alwaysAllow.length > CLOUD_ALWAYS_ALLOW_MAX_RULES) {
      setError({ refused: true, text: CLOUD_ALWAYS_ALLOW_FULL_SENTENCE });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const wanted = cloudAgentUseAnswerOf(next);
      let saved: Limits | null;
      if (viaAccount) {
        try {
          saved = await writeAccount(next);
        } catch (writeError) {
          if (writeError instanceof ListRouteMissing && bridge?.setAgentLimits) {
            setViaAccount(false);
            saved = await writeComputer(next, limits);
          } else {
            throw writeError;
          }
        }
      } else {
        saved = await writeComputer(next, limits);
      }
      if (saved) setLimits(saved);
      if (saved && cloudAgentUseAnswerOf(saved) !== wanted) {
        setError({ refused: true, text: `That answer isn't saved yet. Update ${BRAND.NAME} on your computer and try again.` });
      }
    } catch (saveError) {
      const notice = noticeOf(saveError, "Couldn't save that.");
      // A refused save through a computer: show what the account holds now.
      if (notice.refused && !viaAccount) await load();
      setError(notice);
    } finally {
      setBusy(false);
    }
  };

  const answer = limits ? cloudAgentUseAnswerOf(limits) : null;
  // "Yes" covers every other Linux rule, so only the Mac and iPhone ones still say something.
  const shown = activeCloudAlwaysAllowRules(limits).filter((rule) => !isCloudAgentUseRule(rule) && !(answer === "yes" && rule.os === "linux"));
  const without = (gone: CloudAgentAlwaysAllowRule): Limits => ({ ...limits, alwaysAllow: (limits?.alwaysAllow ?? []).filter((rule) => rule.id !== gone.id) });

  return (
    <section id="cloud-agent-limits" data-settings-anchor="cloud-agent-limits" className="kit-card adecd-card" aria-label={CLOUD_USE_QUESTION}>
      <header className="kit-card-head">
        <Robot size={14} />
        {CLOUD_USE_QUESTION}
      </header>
      <div className="kit-card-body adecd-always-block" data-testid="cloud-always-allow-section">
        <p className="adecd-always-lead">For Linux computers. Macs and iPhones cost more, so agents ask for those separately.</p>
        <div className="adecd-always-answer" role="radiogroup" aria-label={CLOUD_USE_QUESTION} onKeyDown={moveAnswerFocus}>
          {ANSWERS.map(({ value, label }, index) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={answer === value}
              tabIndex={(answer ? answer === value : index === 0) ? 0 : -1}
              disabled={busy || !limits}
              data-testid={`cloud-agent-use-${value}`}
              onClick={() => { if (limits && answer !== value) void save(withCloudAgentUseAnswer(limits, value, Date.now())); }}
            >
              {label}
            </button>
          ))}
        </div>
        {shown.length > 0 ? (
          <ul className="adecd-always-rows" aria-label="Always allowed">
            {shown.map((rule) => {
              const desc = describeCloudAlwaysAllowRule(rule);
              return (
                <li key={rule.id} data-testid={`cloud-always-allow-rule-${rule.id}`}>
                  <span className="adecd-always-icon" aria-hidden>{ruleIcon(rule)}</span>
                  <b title={desc.title}>{desc.title}</b>
                  <span>{desc.osLabel}</span>
                  <button
                    type="button"
                    className="kit-btn kit-btn-ghost"
                    data-size="sm"
                    disabled={busy}
                    aria-label={`Remove ${desc.title} (${desc.osLabel})`}
                    data-testid={`cloud-always-allow-remove-${rule.id}`}
                    onClick={() => void save(without(rule))}
                  >
                    Remove
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
        {error ? (
          // A 409 means another device saved first and ADE loaded its list:
          // news. A refusal says the server's sentence. Neither is a bug, so
          // neither has Report; only a throw from ADE itself does.
          <Banner
            layout="inline"
            model={{
              id: "cloud-always-allow-error",
              tone: error.text === CLOUD_ALWAYS_ALLOW_CHANGED_SENTENCE ? "info" : error.refused ? "warning" : "error",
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

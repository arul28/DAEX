import React, { useEffect, useRef, useState } from "react";
import { ArrowUp, CircleNotch, ShieldCheck } from "@phosphor-icons/react";
import { MODEL_REGISTRY } from "../../../shared/modelRegistry";
import { matchT3Model, type T3Model } from "../../../shared/t3Model";
import { T3Mark } from "../onboarding/T3Mark";
import type { AgentChatEventEnvelope, AgentChatSession, OpenProjectBinding } from "../../../shared/types";
import "../onboarding/t3Import.css";

/** Render imported text literally. It must never run a scene, fetch a remote
 * image, trigger a tool or warm a provider just because someone opened it. */
export function T3HistoryPane({ sessionId, title, pin, onCreated }: {
  sessionId: string;
  title?: string;
  pin: OpenProjectBinding;
  onCreated?: (session: AgentChatSession) => void | Promise<void>;
}) {
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const [events, setEvents] = useState<AgentChatEventEnvelope[]>([]);
  const [after, setAfter] = useState(0);
  const [more, setMore] = useState<number>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(false);
    void window.ade.agentChat.getEventHistoryPage({ sessionId, beforeOffset: 0, afterOffset: after, maxBytes: 128_000 }, pinRef.current)
      .then(page => {
        if (cancelled) return;
        const first = page.events[0]?.sequence;
        if (!first || page.sessionId !== sessionId) throw new Error();
        setEvents(previous => after === 0 ? page.events : [...previous.filter(event => (event.sequence ?? 0) < first), ...page.events]);
        setMore(page.hasNewer ? page.endOffset : undefined);
      }).catch(() => { if (!cancelled) setError(true); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [pin.key, sessionId, after, retry]);
  return <section className="t3-reader" aria-label="Imported chat">
    <header><T3Mark size={36} /><div><span className="t3-eyebrow">Imported from T3 Code</span><h2>{title ?? "Imported chat"}</h2></div></header>
    <div className="t3-scroll">
      {events.map(({ event, timestamp, sequence }) => {
        if (event.type !== "user_message" && event.type !== "text") return null;
        return <article key={sequence} className={event.type === "user_message" ? "t3-question" : ""}>
          <strong>{event.type === "user_message" ? "You" : "Assistant"}</strong>
          <time dateTime={timestamp}>{new Date(timestamp).toLocaleString()}</time>
          <div>{event.text}</div>
        </article>;
      })}
      {loading ? <p role="status">Reading chat…</p> : error ? <p role="alert">Couldn’t read this copy. <button onClick={() => setRetry(n => n + 1)}>Retry</button></p>
        : more != null ? <button onClick={() => setAfter(more)}>Load more messages</button>
        : <p className="t3-end">End of imported chat</p>}
    </div>
    {events.length > 0 && (pin.kind === "local" && window.ade.app.t3Import && onCreated
      ? <T3Composer sourceId={sessionId} original={events[0].provenance?.t3Model} pin={pin} open={onCreated} />
      : <div className="t3-end">Open this project on its local desktop to continue.</div>)}
  </section>;
}

const choices = MODEL_REGISTRY.filter(model => !model.deprecated &&
  (model.providerRoute === "codex-cli" || model.providerRoute === "claude-cli"));

function T3Composer({ sourceId, pin, original, open }: {
  sourceId: string;
  pin: OpenProjectBinding;
  original?: T3Model;
  open: (session: AgentChatSession) => void | Promise<void>;
}) {
  const [match] = useState(() => original && matchT3Model(original, choices));
  const [modelId, setModelId] = useState(match?.modelId ?? "");
  const [effort, setEffort] = useState(match?.t3Model.effort ?? "");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [limit, setLimit] = useState<{ kept: number; total: number }>();
  const [target, setTarget] = useState<AgentChatSession>();
  const [sent, setSent] = useState(false);
  const sending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [requestId] = useState(() => crypto.randomUUID());
  const model = choices.find(choice => choice.id === modelId);
  const disabled = !model || !text.trim() || busy || limit?.kept === 0;
  const provider = model?.providerRoute === "claude-cli" ? "Claude" : "Codex";

  async function submit() {
    if (disabled || sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailure("");
    let session = target;
    let delivered = sent;
    try {
      if (!session) {
        const result = await window.ade.app.t3Import!({
          action: "fork", root: pin.rootPath,
          fork: { sourceId, requestId, modelId, effort: effort || undefined, acceptedTurnCount: limit?.kept },
        });
        if (result.kind === "shortened") {
          setLimit(result);
          return;
        }
        if (result.kind !== "ready") throw new Error();
        session = result.session;
        setTarget(session);
      }
      if (!delivered) {
        await window.ade.agentChat.send({ sessionId: session.id, text: text.trim(), clientSendId: requestId }, pin);
        delivered = true;
        setSent(true);
      }
      if (mounted.current) await open(session);
    } catch {
      setFailure(delivered ? "Message sent. Open your new chat in Work."
        : session ? "Couldn’t confirm delivery. Check the new chat in Work or retry this message."
        : "Couldn’t prepare this chat. Check your model sign-in and local project, then try again.");
    } finally {
      setBusy(false);
      sending.current = false;
    }
  }

  return <form className="t3-compose" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <div className="t3-compose-fields">
      <textarea aria-label="Continue this conversation" placeholder="Ask a follow-up…" rows={2} maxLength={16000}
        onKeyDown={event => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
            event.preventDefault();
            if (!limit) void submit();
          }
        }}
        readOnly={busy || !!target} value={text} onChange={event => setText(event.target.value)} />
      <div className="t3-controls">
        <select aria-label="Model for the new chat" value={modelId} disabled={busy || !!target} onChange={event => {
          setModelId(event.target.value);
          setEffort(event.target.value === match?.modelId ? match.t3Model.effort ?? "" : "");
          setLimit(undefined);
          setFailure("");
        }}>
          <option value="" disabled>Choose a model</option>
          {choices.map(choice => <option key={choice.id} value={choice.id}>
            {choice.displayName}{choice.id === match?.modelId ? " · T3 Code" : ""}
          </option>)}
        </select>
        {model?.reasoningTiers?.length ? <select aria-label="Reasoning effort" disabled={busy || !!target} value={effort}
          onChange={event => setEffort(event.target.value)}>
          <option value="">Default effort</option>
          {model.reasoningTiers.filter(tier => tier !== "ultracode").map(tier =>
            <option key={tier} value={tier}>{tier === "xhigh" ? "Extra high" : tier[0].toUpperCase() + tier.slice(1)}</option>)}
        </select> : null}
        <button type="submit" className="t3-primary" disabled={disabled}>
          {busy ? <CircleNotch className="t3-spin" /> : <ArrowUp weight="bold" />}
          {busy ? "Starting…" : sent ? "Open chat" : target ? "Retry send" : limit ? "Send recent turns" : "Send"}
        </button>
      </div>
    </div>
    {failure ? <p role="alert">{failure}</p> : limit ? <p role="alert">{limit.kept
      ? `Only the latest ${limit.kept} of ${limit.total} turns fit. Send these to ${provider} in a new chat?`
      : "No complete turn fits this model. Choose a model with a larger context window."}</p>
      : <p><ShieldCheck size={15} />{model
        ? `Send shares this conversation’s text with ${provider} in a new chat with default permissions. The original stays here.`
        : "No exact model match. Choose a model before sharing this conversation in a new chat."}</p>}
  </form>;
}

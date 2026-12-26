import React, { useEffect, useRef, useState } from "react";
import { ArrowUp, ShieldCheck } from "@phosphor-icons/react";
import { MODEL_REGISTRY } from "../../../shared/modelRegistry";
import { continuesT3Chat, matchT3Model, t3EffortTiers, type T3Model } from "../../../shared/t3Model";
import { T3Mark } from "../onboarding/T3Mark";
import { ModelPicker } from "../shared/ModelPicker/ModelPicker";
import { ReasoningEffortPicker } from "../shared/ModelPicker/ReasoningEffortPicker";
import { Banner, NoticeButton } from "../ui/notice";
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
        if (!first || page.sessionId !== sessionId) throw new Error("Unexpected page");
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
      {loading && <p role="status" className="t3-end">Reading chat…</p>}
      {error && <Banner model={{
        id: "t3-history-read", tone: "error", title: "Couldn’t read this copy", report: { surface: "t3_history" },
        actions: [{ label: "Retry", onClick: () => setRetry(n => n + 1) }],
      }} />}
      {!loading && !error && (more != null
        ? <NoticeButton tone="accent" action={{ label: "Load more messages", variant: "secondary", onClick: () => setAfter(more) }} />
        : <p className="t3-end">End of imported chat</p>)}
    </div>
    {events.length > 0 && (pin.kind === "local" && window.ade.app.t3Fork && onCreated
      ? <T3Composer sourceId={sessionId} original={events[0].provenance?.t3Model} pin={pin} fork={window.ade.app.t3Fork} open={onCreated} />
      : <div className="t3-end">Open this project on its local desktop to continue.</div>)}
  </section>;
}

const choices = MODEL_REGISTRY.filter(continuesT3Chat);
const choiceIds = choices.map(choice => choice.id);

function T3Composer({ sourceId, pin, original, fork, open }: {
  sourceId: string;
  pin: OpenProjectBinding;
  original?: T3Model;
  fork: NonNullable<typeof window.ade.app.t3Fork>;
  open: (session: AgentChatSession) => void | Promise<void>;
}) {
  const [match] = useState(() => original && matchT3Model(original, choices));
  const [modelId, setModelId] = useState(match?.modelId ?? "");
  const [effort, setEffort] = useState<string | null>(match?.t3Model.effort ?? null);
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
  // Names one new chat, so a retry finds the chat an earlier try made. Another
  // model or effort asks for a different chat.
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const model = choices.find(choice => choice.id === modelId);
  const disabled = !model || !text.trim() || limit?.kept === 0;
  const fixed = busy || !!target;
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
        const result = await fork(pin.rootPath, {
          sourceId, requestId, modelId, effort: effort ?? undefined, acceptedTurnCount: limit?.kept,
        });
        if (result.kind === "shortened") {
          setLimit(result);
          return;
        }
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
      if (delivered) setFailure("Message sent. Open your new chat in Work.");
      else if (session) setFailure("Couldn’t confirm delivery. Check the new chat in Work or retry this message.");
      else setFailure("Couldn’t prepare this chat. Check your model sign-in and local project, then try again.");
    } finally {
      setBusy(false);
      sending.current = false;
    }
  }

  let label = "Send";
  if (sent) label = "Open chat";
  else if (target) label = "Retry send";
  else if (limit) label = "Send recent turns";

  return <div className="t3-compose">
    <div className="t3-compose-fields">
      <textarea aria-label="Continue this conversation" placeholder="Ask a follow-up…" rows={2} maxLength={16000}
        onKeyDown={event => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
            event.preventDefault();
            if (!limit) void submit();
          }
        }}
        readOnly={fixed} value={text} onChange={event => setText(event.target.value)} />
      <div className="t3-controls">
        <ModelPicker compact emptyLabel="Choose a model" value={modelId} models={choices} availableModelIds={choiceIds} constrainToAvailableModelIds
          listsHarnessPresets={false} runtimePin={pin} disabled={fixed}
          onChange={next => {
            if (next === modelId) return;
            setModelId(next);
            setEffort(next === match?.modelId ? match.t3Model.effort ?? null : null);
            setRequestId(crypto.randomUUID());
            setLimit(undefined);
            setFailure("");
          }} />
        {model && <ReasoningEffortPicker compact modelId={modelId} reasoningTiers={t3EffortTiers(model)} useFamilyDefaults={false}
          showFamilyDefault={false} reasoningEffort={effort} disabled={fixed} onChange={next => {
            if (next === effort) return;
            setEffort(next);
            setRequestId(crypto.randomUUID());
          }} />}
        <NoticeButton tone="accent" size="md" action={{
          label: busy ? "Starting…" : label, variant: "solid", busy, disabled,
          icon: <ArrowUp size={13} weight="bold" />, onClick: () => void submit(),
        }} />
      </div>
    </div>
    {failure && <Banner model={sent
      ? { id: "t3-continue-sent", tone: "info", title: failure }
      : { id: "t3-continue-failed", tone: "error", title: failure, report: { surface: "t3_continue" } }} />}
    {!failure && limit && <Banner model={{
      id: "t3-continue-limit", tone: "warning", report: false,
      title: limit.kept ? `Only the latest ${limit.kept} of ${limit.total} turns fit` : "No complete turn fits this model",
      detail: limit.kept ? `Send these to ${provider} in a new chat?` : "Choose a model with a larger context window.",
    }} />}
    {!failure && !limit && <p><ShieldCheck size={15} aria-hidden />{model
      ? `Send shares this conversation’s text with ${provider} in a new chat with default permissions. The original stays here.`
      : "No exact model match. Choose a model before sharing this conversation in a new chat."}</p>}
  </div>;
}

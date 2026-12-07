/** `chat_read`: a chat's transcript, opened from a failed launch or a message line. */
import { buildChatMetaBar, fetchChatMeta, metaFrom, refreshChatMeta } from "./chatMeta";
import { createComposer } from "./composer";
import { h, isObj, num, plural, rows, safeLink, str } from "./dom";
import { drill, frame, scoped, setFrameTitle, state } from "./frame";
import { callResult, canCallTools, canWrite, openLink, reportSize } from "./host";
import { mdBlocks, withoutInternalLines } from "./markdown";
import type { AgentChatTranscriptEntry, ChatStatusResult, Scope, TranscriptRead } from "./types";

function entryKey(e: AgentChatTranscriptEntry): string {
  const id = str(e.messageId) ?? str(e.itemId);
  // Codex can assign commentary and the final reply the same messageId with distinct phases.
  if (id) return `id:${id}\u0000${str(e.phase) ?? ""}`;
  return `${e.role}|${str(e.timestamp) ?? ""}|${(str(e.displayText) ?? str(e.text) ?? "").slice(0, 120)}`;
}

/** A transcript entry's node; null for a reply that is only a workflow's own progress lines, which is left out. */
function entryNode(e: AgentChatTranscriptEntry): HTMLElement | null {
  const text = str(e.displayText) ?? str(e.text) ?? "(empty)";
  if (e.role === "user") return h("div", { cls: "u" }, text);
  // `ship · iter 0/5 · POLL → DECIDE …` lines are for the agent, not the person.
  const shown = withoutInternalLines(text);
  return shown ? mdBlocks(shown, h("div", { cls: "a" })) : null;
}
function appendEntry(parent: Node, e: AgentChatTranscriptEntry): void {
  const node = entryNode(e);
  if (node) parent.appendChild(node);
}

function syncScrollFades(el: HTMLElement): void {
  const overflow = el.scrollHeight > el.clientHeight + 4;
  el.dataset.ft = String(overflow && el.scrollTop > 6);
  el.dataset.fb = String(overflow && el.scrollTop + el.clientHeight < el.scrollHeight - 6);
}

function applyChatMeta(
  card: HTMLElement,
  metaSlot: HTMLElement,
  openSlot: HTMLElement | null,
  st: ChatStatusResult | null,
  scope: Scope,
): void {
  if (!st) return;
  const title = str(st.title);
  if (title) setFrameTitle(card, title);
  const bar = buildChatMetaBar(metaFrom(st), scope, { showPhase: true, title });
  if (bar) {
    metaSlot.replaceChildren(bar);
    metaSlot.hidden = false;
  }
  const link = safeLink(st.link);
  if (link && openSlot) {
    openSlot.replaceChildren(h("button", { cls: "btn sm ghost", type: "button", onclick: () => openLink(link) }, "Open ↗"));
    openSlot.hidden = false;
  }
  reportSize();
}

function formatMessageCount(shown: number, total: number, hasEarlier: boolean): string {
  if (total > shown) return `${shown} of ${total}`;
  if (hasEarlier) return `${shown}+ messages`;
  return plural(shown, "message");
}

export function viewChatRead(r: unknown, scope: Scope): HTMLElement {
  const read = (isObj(r) ? r : {}) as Partial<TranscriptRead>;
  const entries = rows<AgentChatTranscriptEntry>(read.entries);
  const sessionId = str(read.sessionId) ?? str(state.args.session);
  let total = num(read.totalEntries) ?? entries.length;
  const canRead = !!(sessionId && canCallTools());
  const writable = !!(sessionId && canWrite());
  const metaSlot = h("div", { hidden: "" });

  if (!entries.length) {
    const filtered = !!(state.args.since || state.args.final);
    const msg = filtered ? "No new messages" : "No messages yet";
    const openSlot = h("span", { hidden: "" });
    const act = canRead
      ? h("button", {
          cls: "btn sm ghost", type: "button",
          onclick: () => drill("chat_read", scoped(scope, { session: sessionId }), "chat"),
        }, filtered ? "Show recent" : "Refresh")
      : null;
    const body = h("div", null,
      metaSlot,
      h("div", { cls: "empty-note" }, h("span", { cls: "grow" }, msg), act, openSlot));
    const card = frame(scope, state.title || "Chat", null, body);
    if (canRead && sessionId) fetchChatMeta(sessionId, scope).then((st) => applyChatMeta(card, metaSlot, openSlot, st, scope));
    return card;
  }

  let cursor: number | null = num(read.nextCursor);
  let hasEarlier = read.truncated === true || cursor !== null;
  const seen = new Set(entries.map(entryKey));
  let shownCount = entries.length;
  let opSeq = 0;

  const tx = h("div", { cls: "tx", role: "log", "aria-label": "Transcript", tabindex: "0", "data-expanded": "false" });
  const earlierBtn: HTMLButtonElement | null = canRead
    ? h("button", { cls: "btn sm ghost tx-earlier", type: "button", hidden: !hasEarlier }, "Load earlier messages")
    : null;
  if (earlierBtn) tx.appendChild(earlierBtn);
  else if (hasEarlier) tx.appendChild(h("div", { cls: "eyebrow tx-note" }, "Earlier messages not shown"));

  const msgBox = h("div", { cls: "tx-msgs" });
  for (const e of entries) appendEntry(msgBox, e);
  tx.appendChild(msgBox);

  const updateFades = () => syncScrollFades(tx);
  tx.addEventListener("scroll", updateFades, { passive: true });

  let cardRef: HTMLElement | null = null;
  const syncCount = () => {
    const el = cardRef?.querySelector(".head .count");
    if (el) el.textContent = formatMessageCount(shownCount, total, hasEarlier);
  };

  const fetchPage = async (beforeVal: number): Promise<Partial<TranscriptRead>> => {
    const res = await callResult<unknown>(
      "chat_read",
      scoped(scope, { session: sessionId, before: beforeVal, limit: Math.max(shownCount, 20) }),
      "Could not load earlier messages.",
    );
    return (isObj(res) ? res : {}) as Partial<TranscriptRead>;
  };

  let refreshBtn: HTMLButtonElement | null = null;
  const setReadBusy = (mode: "earlier" | "refresh" | null, earlierLabel = "Load earlier messages") => {
    const busy = mode !== null;
    if (earlierBtn) {
      earlierBtn.disabled = busy;
      earlierBtn.textContent = mode === "earlier" ? "Loading…" : earlierLabel;
    }
    if (refreshBtn) {
      refreshBtn.disabled = busy;
      refreshBtn.textContent = mode === "refresh" ? "Refreshing…" : "Refresh";
    }
  };

  if (earlierBtn && sessionId) {
    earlierBtn.addEventListener("click", () => {
      const mine = ++opSeq;
      setReadBusy("earlier");
      const prevHeight = tx.scrollHeight;
      (async () => {
        // Default chat_read omits nextCursor; `before: 0` returns the newest page + nextCursor.
        // Keep only entries strictly older than the first displayed entry so newly arrived replies never land at the top.
        let page = await fetchPage(cursor ?? 0);
        let pageEntries = rows<AgentChatTranscriptEntry>(page.entries);
        let nextCur = num(page.nextCursor);
        let older: AgentChatTranscriptEntry[];
        if (cursor === null) {
          const overlap = pageEntries.findIndex((e) => seen.has(entryKey(e)));
          if (overlap > 0) {
            older = pageEntries.slice(0, overlap);
          } else if (nextCur !== null) {
            page = await fetchPage(nextCur);
            pageEntries = rows<AgentChatTranscriptEntry>(page.entries);
            nextCur = num(page.nextCursor);
            const secondOverlap = pageEntries.findIndex((e) => seen.has(entryKey(e)));
            older = secondOverlap >= 0 ? pageEntries.slice(0, secondOverlap) : pageEntries;
          } else {
            older = [];
          }
        } else {
          const overlap = pageEntries.findIndex((e) => seen.has(entryKey(e)));
          older = overlap >= 0 ? pageEntries.slice(0, overlap) : pageEntries;
        }
        if (opSeq !== mine) return;
        const fresh = older.filter((e) => !seen.has(entryKey(e)));
        const frag = document.createDocumentFragment();
        for (const e of fresh) {
          seen.add(entryKey(e));
          appendEntry(frag, e);
        }
        if (fresh.length) {
          msgBox.insertBefore(frag, msgBox.firstChild);
          shownCount += fresh.length;
        }
        cursor = nextCur;
        // Tool-only stretches can return 0 text entries while nextCursor still points to earlier messages.
        hasEarlier = cursor !== null;
        earlierBtn.hidden = !hasEarlier;
        setReadBusy(null);
        syncCount();
        tx.scrollTop += tx.scrollHeight - prevHeight;
        updateFades();
        reportSize();
      })().catch(() => {
        if (opSeq !== mine) return;
        setReadBusy(null, "Try loading earlier again");
      });
    });
  }

  const expandBtn = h("button", { cls: "btn sm ghost", type: "button", hidden: "" }, "Expand");
  expandBtn.addEventListener("click", () => {
    const next = tx.dataset.expanded !== "true";
    tx.dataset.expanded = String(next);
    expandBtn.textContent = next ? "Compact" : "Expand";
    requestAnimationFrame(() => { updateFades(); reportSize(); });
  });

  const openSlot = h("span", { hidden: "" });
  const foot = h("div", { cls: "foot" }, expandBtn);

  if (canRead && sessionId) {
    refreshBtn = h("button", { cls: "btn sm ghost", type: "button", title: "Refresh messages" }, "Refresh");
    refreshBtn.addEventListener("click", () => {
      const mine = ++opSeq;
      setReadBusy("refresh");
      refreshChatMeta(sessionId, scope).then((st) => {
        if (opSeq === mine && cardRef) applyChatMeta(cardRef, metaSlot, openSlot, st, scope);
      }).catch(() => { /* keep existing header metadata */ });
      callResult<unknown>("chat_read", scoped(scope, { session: sessionId }), "Refresh failed").then((res) => {
        if (opSeq !== mine) return;
        const fresh = (isObj(res) ? res : {}) as Partial<TranscriptRead>;
        const freshEntries = rows<AgentChatTranscriptEntry>(fresh.entries);
        if (freshEntries.length) {
          seen.clear();
          msgBox.textContent = "";
          for (const e of freshEntries) {
            seen.add(entryKey(e));
            appendEntry(msgBox, e);
          }
          shownCount = freshEntries.length;
          total = num(fresh.totalEntries) ?? shownCount;
          cursor = num(fresh.nextCursor);
          hasEarlier = fresh.truncated === true || cursor !== null;
          if (earlierBtn) earlierBtn.hidden = !hasEarlier;
          syncCount();
          requestAnimationFrame(() => { tx.scrollTop = tx.scrollHeight; updateFades(); reportSize(); });
        }
        setReadBusy(null);
      }).catch(() => {
        if (opSeq !== mine) return;
        setReadBusy(null);
      });
    });

    const composer = writable
      ? createComposer({
          scope,
          sessionId,
          placeholder: "Send a message…",
          ariaLabel: "Send a message",
          onSent: (text) => {
            msgBox.appendChild(h("div", { cls: "u" }, text));
            shownCount += 1;
            total = Math.max(total + 1, shownCount);
            syncCount();
            requestAnimationFrame(() => { tx.scrollTop = tx.scrollHeight; updateFades(); reportSize(); });
          },
        })
      : null;

    foot.append(h("span", { cls: "foot-spacer" }), refreshBtn);
    if (composer) foot.append(h("button", { cls: "btn sm ghost", type: "button", onclick: composer.toggle }, "Reply"));
    foot.append(openSlot);
    if (composer) foot.append(composer.bar, composer.live);
  }

  const wrap = h("div", { cls: "tx-wrap" }, metaSlot, tx, foot);
  const countLabel = formatMessageCount(shownCount, total, hasEarlier);
  const card = frame(scope, state.title || "Chat", countLabel, wrap);
  cardRef = card;
  if (canRead && sessionId) fetchChatMeta(sessionId, scope).then((st) => applyChatMeta(card, metaSlot, openSlot, st, scope));

  requestAnimationFrame(() => {
    const overflows = tx.scrollHeight > tx.clientHeight + 12;
    expandBtn.hidden = !overflows;
    const last = msgBox.lastElementChild as HTMLElement | null;
    if (overflows && last && last.offsetHeight < tx.clientHeight - 16) {
      tx.scrollTop = tx.scrollHeight;
    } else if (overflows && last) {
      tx.scrollTop = Math.max(0, last.offsetTop - 10);
    }
    updateFades();
    if (!overflows && !canRead) foot.hidden = true;
    reportSize();
  });
  return card;
}

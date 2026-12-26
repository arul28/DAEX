import type { CloudScoutTexts } from "../../../account-directory/src/cloud/contract";
import { BRAND } from "../shared/brand";
import { installBrowserMockCards } from "./browserMockCards";
import { SCOUT_TEXTING_ASK, SCOUT_TEXTING_QUESTION_ID, SCOUT_TEXTING_REQUEST_METADATA_KEY } from "../shared/scoutTexting";

/**
 * `?mockScoutTexts=<off|flow|pending|problem|expired|on|other|wake|hidden>`: texting a scout
 * (`adeCloud.accountCall({ call: "scoutTexts" })`). Set up, switch and turn off
 * work, and asking the scout raises its setup card in the chat. `flow` is `off`
 * whose first text comes in 5 s after a number is given. `wake`: the resting
 * DAEX Cloud scout is the one texted, and a text comes in 6 s after its page opens.
 */
export function installBrowserMockScoutTexts(ade: any, { scoutId, otherScoutId, sessionIdOf, emit }: {
  scoutId: string;
  otherScoutId: string;
  sessionIdOf: (botId: string) => string;
  emit: (sessionId: string, event: Record<string, unknown>) => void;
}): void {
  installBrowserMockCards((kind, event, sessionId) => emit(sessionId ?? sessionIdOf(scoutId), { ...event, itemId: `mock-card-${kind}` }));
  const mode = new URLSearchParams(window.location.search).get("mockScoutTexts");
  if (!mode) return;
  const line = { number: "+14155550142", phoneLast4: "0199", link: "sms:+14155550142&body=Hi%20Release%20Scout%2C%20it's%20me%20(482913)" };
  const pending = (botId: string, phoneLast4 = line.phoneLast4): CloudScoutTexts => ({ state: "pending", botId, ...line, phoneLast4 });
  const on = (botId: string, phoneLast4 = line.phoneLast4): CloudScoutTexts => ({ state: "on", botId, ...line, phoneLast4, lastTextAt: null });
  let texts: CloudScoutTexts = mode === "pending" ? pending(scoutId)
    : mode === "problem" ? { ...pending(scoutId), problem: { kind: "wrong_sender", at: Date.now() } } as CloudScoutTexts
      : mode === "on" ? on(scoutId)
        : mode === "other" || mode === "wake" ? on(otherScoutId)
          : mode === "hidden" ? { state: "hidden" }
            : mode === "expired" ? { state: "off", problem: { kind: "expired", at: Date.now() } }
              : { state: "off" };
  let givenAt = 0;
  let firstReadAt = 0;

  const chatSend = ade.agentChat?.send;
  if (ade.agentChat) ade.agentChat.send = async (args: any) => {
    if (args?.text !== SCOUT_TEXTING_ASK) return await chatSend?.(args);
    const botId = String(args.sessionId ?? "").replace(/-chat$/, "") || scoutId;
    const sessionId = sessionIdOf(botId);
    const turnId = `mock-texting-${Date.now()}`;
    const itemId = `${turnId}-card`;
    const question = `Enter your iPhone's number here, then send the first text. No box for it? Update ${BRAND.NAME}.`;
    emit(sessionId, { type: "user_message", text: args.text, turnId });
    emit(sessionId, { type: "text", turnId, itemId: `${turnId}-text`, text: "Fill in the card below and we're set." });
    emit(sessionId, {
      type: "approval_request",
      itemId,
      turnId,
      description: question,
      detail: { request: {
        requestId: itemId, itemId, turnId, source: "ade", kind: "structured_question", title: "Text Release Scout from iMessage", description: question,
        blocking: true, allowsFreeform: false, canProceedWithoutAnswer: false,
        providerMetadata: { [SCOUT_TEXTING_REQUEST_METADATA_KEY]: { botId, name: "Release Scout" } },
        questions: [{ id: SCOUT_TEXTING_QUESTION_ID, header: "Texting", question, allowsFreeform: false, options: [{ label: "Done", value: "done" }] }],
      } },
    });
  };

  const bridge = ade.adeCloud ?? {};
  const previousCall = bridge.accountCall;
  ade.adeCloud = {
    ...bridge,
    accountCall: async (call: { call: string; botId?: string; phone?: string }) => {
      if (call.call === "setUpScoutTexts") {
        texts = call.phone ? pending(call.botId!, call.phone.slice(-4)) : on(call.botId!);
        givenAt = Date.now();
      } else if (call.call === "turnOffScoutTexts") {
        texts = { state: "off" };
      } else if (call.call !== "scoutTexts") {
        return typeof previousCall === "function" ? await previousCall(call) : null;
      } else if (mode === "flow" && texts.state === "pending" && Date.now() - givenAt > 5_000) {
        texts = on(texts.botId, texts.phoneLast4);
      } else if (mode === "wake" && texts.state === "on" && !texts.lastTextAt) {
        firstReadAt ||= Date.now();
        if (Date.now() - firstReadAt > 6_000) texts = { ...texts, lastTextAt: Date.now() };
      }
      return { ok: true, result: texts };
    },
  };
}

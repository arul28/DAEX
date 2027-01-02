import { ownQuestionValue, QUESTION_SKIPPED_FOR_REPLY_ANSWER } from "../../../shared/pendingInputAnswers";

type CardAnswers = Readonly<Record<string, string | string[]>>;
type NativeAnswer = { picks: string[]; notes: string[] };

/**
 * Card values are ordered picks followed by a possible note. Once the
 * selection is full, even an exact option label is the person's note.
 * Keep a separate responseText out of option matching altogether.
 */
export function nativeQuestionAnswers(
  questions: readonly { id: string; choices: readonly string[]; maxSelections: number }[],
  response: { rawAnswers?: CardAnswers; answers?: CardAnswers; responseText?: string | null },
): NativeAnswer[] {
  const text = response.responseText?.trim();
  let target: NativeAnswer | undefined;
  let hasSkip = false;
  const parts = questions.map(({ id, choices, maxSelections }) => {
    const raw = ownQuestionValue(response.rawAnswers ?? response.answers, id);
    const values = Array.isArray(raw) ? raw : [raw];
    const part: NativeAnswer = { picks: [], notes: [] };
    let skipped = false;
    for (const value of values) {
      if (typeof value !== "string" || !value.trim()) continue;
      const entry = choices.includes(value) ? value : value.trim();
      if (entry === QUESTION_SKIPPED_FOR_REPLY_ANSWER) {
        skipped = true;
        continue;
      }
      target = part;
      if (part.picks.length < maxSelections && choices.includes(entry) && !part.picks.includes(entry)) {
        part.picks.push(entry);
      } else {
        part.notes.push(entry);
      }
    }
    if (skipped && !part.picks.length && !part.notes.length) {
      part.notes.push(QUESTION_SKIPPED_FOR_REPLY_ANSWER);
      hasSkip = true;
    }
    return part;
  });
  // A skip cannot qualify a real answer, nor can a skip-only map tell us
  // which other field the text should qualify.
  if (target && text === QUESTION_SKIPPED_FOR_REPLY_ANSWER) return parts;
  if (!target && !hasSkip) target = parts[0];
  // A caller with only the normalized map may already have folded in the
  // text. With raw picks a matching separate note still belongs in the reply.
  if (target && text && !target.notes.includes(text)
    && (response.rawAnswers || !target.picks.includes(text))) {
    target.notes.push(text);
  }
  return parts;
}

export function nativeAnswerText({ picks, notes }: NativeAnswer): string {
  const selected = picks.join(", ");
  const note = notes.join("\n");
  return selected && note ? `${selected}\nNote: ${note}` : selected || note;
}

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { LaneTemplate } from "../../../shared/types";

/**
 * A repository's lane templates in the account: one row that holds the whole
 * list. Every version reads and writes that list, so two computers that change
 * it at the same time join their lists here instead of one replacing the other.
 */
export const LANE_TEMPLATES_KEY = "lanes.templates";

/** The relay's cap on one setting's JSON (`MAX_SETTING_VALUE_BYTES` in push-relay `accountSettings.ts`), so on the whole list. */
export const MAX_ACCOUNT_SETTING_CHARS = 16_000;

export const accountSettingSize = (value: unknown): number => (JSON.stringify(value) ?? "").length;

const listOf = (value: unknown): LaneTemplate[] => Array.isArray(value)
  ? value.filter((entry): entry is LaneTemplate => Boolean(entry) && typeof entry === "object" && typeof (entry as LaneTemplate).id === "string")
  : [];
const find = (list: readonly LaneTemplate[], id: string): LaneTemplate | undefined => list.find((template) => template.id === id);

/** When each template was last edited, by its id; one that isn't here is as old as its list. */
export type LaneTemplateTimes = Record<string, string>;
const EDITED = "editedAt";
const contentMark = (template: LaneTemplate): string => createHash("sha256").update(JSON.stringify(template)).digest("hex").slice(0, 8);

/**
 * The list as the account holds it: each template names its edit time, with a mark of the content it is for. A version
 * from before this passes the field on or drops it, and an edit it makes no longer fits the mark.
 */
export function withLaneTemplateTimes(templates: unknown, times: LaneTemplateTimes): unknown {
  if (!Array.isArray(templates)) return templates;
  return templates.map((template: LaneTemplate | null) => template && times[template.id] ? { ...template, [EDITED]: `${times[template.id]} ${contentMark(template)}` } : template);
}

/** The account's list without those times, and the times that fit their template. */
export function takeLaneTemplateTimes(value: unknown): { value: unknown; times: LaneTemplateTimes } {
  const times: LaneTemplateTimes = {};
  if (!Array.isArray(value)) return { value, times };
  const templates = value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || !(EDITED in entry)) return entry;
    const { [EDITED]: edited, ...template } = entry as LaneTemplate & { [EDITED]: unknown };
    const [at = "", mark] = typeof edited === "string" ? edited.split(" ") : [];
    if (mark === contentMark(template) && Number.isFinite(Date.parse(at))) times[template.id] = at;
    return template;
  });
  return { value: templates, times };
}

/** The times of `list`, each from the first of `from` that holds the same template. */
export function laneTemplateTimes(list: unknown, ...from: Array<{ value: unknown; times?: LaneTemplateTimes }>): LaneTemplateTimes {
  return Object.fromEntries(listOf(list).flatMap((template) => {
    const same = from.find((other) => isDeepStrictEqual(find(listOf(other.value), template.id), template));
    const at = same?.times?.[template.id];
    return at ? [[template.id, at]] : [];
  }));
}

/** The times of a list saved here `at`: what the save doesn't change keeps its own. */
export function editedLaneTemplateTimes(list: unknown, before: { value: unknown; times?: LaneTemplateTimes } | undefined, at: string): LaneTemplateTimes {
  const now = { value: list, times: Object.fromEntries(listOf(list).map(({ id }) => [id, at])) };
  return laneTemplateTimes(list, ...(before ? [before] : []), now);
}

/**
 * The account's list with this computer's changes. `base` is the list both
 * started from. A template taken off on either side stays off; one that `base`
 * doesn't name was never seen by the other side, and stays. Two different edits
 * of one template: the newer one.
 */
export function mergeLaneTemplates(account: unknown, here: unknown, base: unknown, hereIsNewer: (id: string) => boolean): LaneTemplate[] {
  const [theirs, mine, before] = [listOf(account), listOf(here), listOf(base)];
  return [
    ...theirs.flatMap((their) => {
      const my = find(mine, their.id);
      const was = find(before, their.id);
      if (!my) return was ? [] : [their];
      if (isDeepStrictEqual(my, was)) return [their];
      return [isDeepStrictEqual(their, was) || hereIsNewer(my.id) ? my : their];
    }),
    ...mine.filter((my) => !find(theirs, my.id) && !find(before, my.id)),
  ];
}

/**
 * The part of the list the account can hold, and the templates that stay on
 * this computer. One that no longer fits keeps its older version in the account
 * (`onAccount`), so nothing leaves the account for lack of room.
 */
export function splitLaneTemplatesBySize(
  templates: readonly LaneTemplate[],
  onAccount: readonly LaneTemplate[],
): { account: LaneTemplate[]; here: LaneTemplate[] } {
  const sent = new Map<string, LaneTemplate>();
  // The brackets take two, and each template one more for its comma, but the last has none.
  let room = MAX_ACCOUNT_SETTING_CHARS - 1;
  const put = (template: LaneTemplate | undefined): void => {
    if (!template) return;
    const old = sent.get(template.id);
    const size = accountSettingSize(template) + 1 - (old ? accountSettingSize(old) + 1 : 0);
    if (size > room) return;
    room -= size;
    sent.set(template.id, template);
  };
  for (const { id } of templates) put(find(onAccount, id));
  for (const template of templates) put(template);
  return {
    account: templates.flatMap(({ id }) => sent.get(id) ?? []),
    here: templates.filter((template) => sent.get(template.id) !== template),
  };
}

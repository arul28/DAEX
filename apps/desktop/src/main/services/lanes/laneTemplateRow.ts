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

/**
 * The account's list with this computer's changes. `base` is the list both
 * started from. A template taken off on either side stays off; one that `base`
 * doesn't name was never seen by the other side, and stays. Two different edits
 * of one template: the newer list's.
 */
export function mergeLaneTemplates(account: unknown, here: unknown, base: unknown, hereIsNewer: boolean): LaneTemplate[] {
  const [theirs, mine, before] = [listOf(account), listOf(here), listOf(base)];
  return [
    ...theirs.flatMap((their) => {
      const my = find(mine, their.id);
      const was = find(before, their.id);
      if (!my) return was ? [] : [their];
      if (isDeepStrictEqual(my, was)) return [their];
      return [isDeepStrictEqual(their, was) || hereIsNewer ? my : their];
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
  let room = MAX_ACCOUNT_SETTING_CHARS - 2;
  // One more for the comma.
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

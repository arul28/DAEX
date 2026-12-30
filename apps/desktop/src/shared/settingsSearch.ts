/**
 * The one settings search. Cmd-K, the Settings sidebar and `daex settings
 * find` all call `searchSettings`, so a person and an agent find the same
 * card for the same words. An agent also gets whole pages
 * (`findSettingsLinks`). `settingValuesService.test.ts` keeps the everyday
 * phrases that must keep working.
 *
 * To make a setting easier to find, add the words people say to its
 * `keywords` in `settingsManifest.ts`. A keyword that is the whole question
 * ("disk full") always wins.
 */
import { brandSearchQueries } from "./brandSearch";
import { GROK_BUILD_CLOUD_VISIBLE } from "./grokBuildCloud";
import { SETTINGS_ENTRIES, SETTINGS_TABS, mcpCatalogueIdFromAnchor, settingsTabLabel, type SettingEntry, type SettingsLink, type SettingsTab } from "./settingsManifest";

// Words a question carries that say nothing about which setting.
const FILLER = new Set([
  "a", "add", "all", "an", "and", "are", "at", "be", "can", "change", "did", "do", "does", "don't", "dont", "edit", "find",
  "for", "get", "how", "why", "i", "in", "is", "it", "keeps", "let", "make", "manage", "me", "my", "of", "on", "open", "or", "please", "set",
  "setting", "settings", "show", "stop", "that", "the", "this", "to", "too", "turn", "up", "want", "when", "where", "which", "with",
  "you", "your", "off", "configure", "daex", "page", "option", "options",
]);

/** What people call it, and what the manifest calls it. Every form is tried. */
const SAME: Readonly<Record<string, readonly string[]>> = {
  login: ["sign in"],
  logins: ["sign in"],
  signin: ["sign in"],
  logout: ["sign out"],
  signout: ["sign out"],
  asleep: ["sleep", "awake"],
  sleeping: ["awake"],
  alert: ["notification"],
  alerts: ["notification"],
  notifications: ["notification", "notify"],
  loud: ["volume", "sound"],
  noise: ["sound"],
  mac: ["computer"],
  laptop: ["computer"],
  pc: ["computer"],
  machine: ["computer"],
  machines: ["computer"],
  colour: ["color"],
  tiny: ["smaller"],
  huge: ["bigger"],
  larger: ["bigger"],
  spent: ["spend"],
  money: ["spend", "cost"],
  full: ["space"],
  // The product's name, not the word "cloud" inside Cloudflare.
  "daex-cloud": ["daex cloud"],
};

const spaced = (text: string) => ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;

function wordsOf(query: string): { all: string[]; kept: string[] } {
  const all = query
    .toLowerCase()
    .replace(/\bdaex[\s-]+cloud\b/g, "daex-cloud")
    .replace(/\blog (in|out)\b/g, "log$1")
    .split(/[^a-z0-9.'+-]+/)
    .map((word) => word.replace(/^[.'+-]+|[.'+-]+$/g, ""))
    .filter(Boolean);
  const kept = all.filter((word) => !FILLER.has(word));
  return { all, kept: kept.length > 0 ? kept : all };
}

/** "sleeping", "computers" and "shared" start like "sleep", "computer" and "share". */
function stem(word: string): string {
  if (word.length > 6 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 5 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

type Row = { entry: SettingEntry; label: string; tab: string; group: string; keywords: string; exact: ReadonlySet<string> };

let index: readonly Row[] | null = null;

function rows(): readonly Row[] {
  index ??= SETTINGS_ENTRIES.map((entry) => ({
    entry,
    label: spaced(entry.label),
    tab: spaced(settingsTabLabel(entry.tab)),
    group: spaced(entry.group),
    // Two keywords never read as one phrase.
    keywords: ` ${entry.keywords.map((keyword) => spaced(keyword)).join("|")} `,
    exact: new Set([entry.label, ...entry.keywords].map(spaced)),
  }));
  return index;
}

/** How well one form of a word fits a card: its title, its page, its section, then its other words. */
function fit(row: Row, form: string): { whole: number; part: number } {
  const whole = spaced(form);
  const part = ` ${spaced(stem(form)).trim()}`;
  return {
    whole: row.label === whole ? 12 : row.tab === whole ? 11 : row.label.includes(whole) ? 10 : row.tab.includes(whole) ? 5 : row.group.includes(whole) ? 4 : row.keywords.includes(whole) ? 3 : 0,
    part: row.tab.startsWith(part) && !row.tab.trim().includes(" ") ? 10 : row.label.includes(part) ? 8 : row.tab.includes(part) ? 4 : row.group.includes(part) ? 3 : row.keywords.includes(part) ? 2 : 0,
  };
}

type Hit = { entry: SettingEntry; matched: number; score: number };

/** `matched`: the part of the question a card answers, from 0 to 1. */
function searchOne(query: string, candidates: readonly Row[]): Hit[] {
  const { all, kept } = wordsOf(query);
  if (kept.length === 0) return [];
  const phrases = [...new Set([spaced(all.join(" ")), spaced(kept.join(" "))])];
  // About DAEX Cloud, where it is off: any other card is a wrong answer.
  if (kept.includes("daex-cloud") && !candidates.some((row) => row.entry.tab === "ade-cloud")) return [];
  const hits = kept.map((word) => {
    const forms = [word, ...(SAME[word] ?? [])];
    const fits = candidates.map((row) => forms.map((form) => fit(row, form)));
    // "pr" and "ui" are words: only when no card has the word do its first letters count.
    const wholeOnly = word.length <= 3 && fits.some((row) => row.some((one) => one.whole > 0));
    const scores = fits.map((row) => Math.max(...row.map((one) => (wholeOnly ? one.whole : Math.max(one.whole, one.part)))));
    const count = scores.filter((score) => score > 0).length;
    // A word few settings mention ("dark") says more than one many do ("mode").
    const weight = count === 0 ? 0 : 1 + Math.log(candidates.length / count);
    return scores.map((score) => score * weight);
  });
  return candidates.flatMap((row, at) => {
    const scores = hits.map((word) => word[at]!);
    const exact = phrases.some((phrase) => row.exact.has(phrase));
    const matched = exact ? 1 : scores.filter((score) => score > 0).length / kept.length;
    // Most of the question has to be about this card, not one stray word.
    if (matched < 0.5) return [];
    const phrase = exact ? 80 : phrases.some((text) => row.label.includes(text)) ? 24 : phrases.some((text) => row.keywords.includes(text)) ? 10 : 0;
    const score = phrase + scores.reduce((sum, part) => sum + part, 0);
    // A server to add ("Memory", "Fetch") never hides a setting with the same name.
    return [{ entry: row.entry, matched, score: mcpCatalogueIdFromAnchor(row.entry.anchor) ? score / 2 : score }];
  });
}

/**
 * Settings for a few words or a question, best first. Every setting is
 * searched unless `excluded` leaves it out (what a client cannot show).
 * `everyWord`: only cards that answer the whole question, for a list that
 * also holds other things (Cmd-K).
 */
export function searchSettings(
  query: string,
  options: { limit?: number; everyWord?: boolean; excluded?: (entry: SettingEntry) => boolean } = {},
): SettingEntry[] {
  const { limit = 20, everyWord = false, excluded } = options;
  const visible = GROK_BUILD_CLOUD_VISIBLE ? rows() : rows().filter((row) => row.entry.id !== "agents.provider.cursor");
  const candidates = excluded ? visible.filter((row) => !excluded(row.entry)) : visible;
  const best = new Map<string, Hit>();
  // The word "ade" also searches as "daex".
  for (const variant of brandSearchQueries(query.trim())) {
    for (const hit of searchOne(variant, candidates)) {
      const known = best.get(hit.entry.id);
      if (!known || hit.matched > known.matched || (hit.matched === known.matched && hit.score > known.score)) best.set(hit.entry.id, hit);
    }
  }
  // `sort` is stable, so equal cards keep the order of their page.
  const found = [...best.values()].sort((left, right) => right.matched - left.matched || right.score - left.score);
  // A card that answers fewer of the words than the best one is noise.
  return found.filter((hit) => hit.matched === (everyWord ? 1 : found[0]!.matched)).slice(0, limit).map((hit) => hit.entry);
}

/** The pages that a question names: every word that says something is in the page's name. */
function searchPages(query: string): { tab: SettingsTab; exact: boolean }[] {
  const { all, kept } = wordsOf(query);
  if (kept.length === 0) return [];
  const stems = (text: string) => spaced(text).trim().split(" ").map(stem);
  const phrases = [all, kept].map((words) => stems(words.join(" ")).join(" "));
  return SETTINGS_TABS.flatMap((tab) => {
    const names = [tab.label, ...(tab.keywords ?? [])].map(stems);
    const exact = names.some((name) => phrases.includes(name.join(" ")));
    const words = new Set(names.flat());
    return exact || kept.every((word) => stems(word).every((part) => words.has(part))) ? [{ tab, exact }] : [];
  }).sort((left, right) => Number(right.exact) - Number(left.exact));
}

/**
 * What `daex settings find` answers: at most one page, and the best cards. The
 * page comes first when the question is its name ("android emulators"), else
 * after the best card.
 */
export function findSettingsLinks(
  query: string,
  options: { limit?: number; excluded?: (entry: SettingEntry) => boolean } = {},
): SettingsLink[] {
  const { limit = 3, excluded } = options;
  const cards = searchSettings(query, { limit, excluded });
  // A page with no card this client can show is not there.
  const page = searchPages(query).find(({ tab }) => SETTINGS_ENTRIES.some((entry) => entry.tab === tab.id && !excluded?.(entry)));
  if (!page) return cards.map((entry) => ({ kind: "card", entry }));
  // A card named like its page is the page.
  const links: SettingsLink[] = cards
    .filter((entry) => entry.tab !== page.tab.id || entry.label.toLowerCase() !== page.tab.label.toLowerCase())
    .map((entry) => ({ kind: "card", entry }));
  links.splice(page.exact || links.length === 0 ? 0 : 1, 0, { kind: "page", tab: page.tab.id });
  return links.slice(0, limit);
}

import type { CloudCatalog, CloudTierId as CatalogTierId } from "../../../account-directory/src/cloud/contract";
import type { CloudMachine } from "./adeCloud";
import { CLOUD_CREDIT_WORDS, type CloudUnitWords } from "./cloudUnitWords";
import { BRAND } from "./brand";
import { cloudHoursBothText, cloudTierRatePair, type CloudAdsView } from "./cloudAdPriceWords";

/**
 * The sizes of a DAEX Cloud Linux computer: two kinds, Standard and Full, each
 * in steps of memory. Every size, its rate, its disk and whether it is offered
 * come from the server's catalog (`GET /cloud/account`), never from a number
 * here, so a size the server starts to offer shows by itself.
 *
 * Four of them have a name every app and server knows, their tier: Small and
 * Medium (Standard), Large and X-Large (Full). The others have only their own
 * id (`c-4x16`, `vm-8x32`). In the app a size is one word, `CloudSizeId`; what
 * an older app or server may read carries the pair of `cloudSizeFields`.
 *
 * An older server sends no `offered` (its rows with a tier are the offer), and
 * one before that no `tier` either: then a tier is found by its shape, with
 * the labels here and no disk limit.
 */

export type CloudTierId = CatalogTierId;

export const CLOUD_TIER_IDS: readonly CloudTierId[] = ["small", "medium", "large", "xlarge"];

/** A size's own id (`CloudCatalog.sizes[].id`): `c` (standard) or `vm` (full), then CPUs x GB of memory. */
export type CloudOwnSizeId = `c-${number}x${number}` | `vm-${number}x${number}`;

/** A size as one word: its tier, or its own id when it has none (the server's `sizeKeyOf`). */
export type CloudSizeId = CloudTierId | CloudOwnSizeId;

/**
 * The account setting (scope `all`) that holds the size new lanes start with,
 * as one word: a tier, or a size's own id. The app writes it from its
 * preference (`accountSettingsSync.ts`); a brain reads it for `cloud.status`.
 * Small when nothing is saved. An older app keeps its own pick when it reads
 * an own id (it knows no size by that name), and an older brain says it can't
 * tell the default.
 */
export const CLOUD_DEFAULT_TIER_SETTING_KEY = "cloudDefaultTier";

export type CloudTier = {
  id: CloudSizeId;
  /** The size's own id, tier or not: what a request to the server names it by. */
  shapeId: CloudOwnSizeId;
  label: string;
  /** The provider type the size runs as: `default` is a standard computer, `vm` a full one. */
  type: "default" | "vm";
  cpu: number;
  memoryGb: number;
  /** Hours of the plan (Medium-hours) this size uses per hour awake, in thousandths (the account's catalog). 0 for Small, unless Free's Small uses hours (sponsored cards off). */
  multiplierMilli: number;
  /**
   * Pricing v3: the ad price of this size, same unit as `multiplierMilli`
   * (which is then the full price). Null when the server sends none (Pricing
   * v3 doesn't reach the account): one price, today's.
   */
  adMultiplierMilli: number | null;
  /** How far the disk may grow at this size, or null from an older server that does not say. */
  diskMaxGb: number | null;
  /** Whether a new computer or a resize may pick it. False: only a computer that already runs at it shows it. */
  offered: boolean;
};

type CatalogSize = CloudCatalog["sizes"][number];
type SizeShape = Pick<CloudTier, "type" | "cpu" | "memoryGb">;

const TIER_LABELS: Record<CloudTierId, string> = {
  small: "Small",
  medium: "Medium",
  large: "Large",
  xlarge: "X-Large",
};

/** Each tier's shape, on every server: it never changes. */
const TIER_SHAPES: Record<CloudTierId, SizeShape> = {
  small: { type: "default", cpu: 2, memoryGb: 4 },
  medium: { type: "default", cpu: 4, memoryGb: 8 },
  large: { type: "vm", cpu: 4, memoryGb: 8 },
  xlarge: { type: "vm", cpu: 4, memoryGb: 16 },
};

/** The two kinds, as every picker names them. */
export const CLOUD_KIND_LABELS: Readonly<Record<CloudTier["type"], string>> = { default: "Standard", vm: "Full" };

const sameShape = (a: SizeShape, b: SizeShape): boolean => a.type === b.type && a.cpu === b.cpu && a.memoryGb === b.memoryGb;
const ownSizeIdOf = (shape: SizeShape): CloudOwnSizeId => `${shape.type === "vm" ? "vm" : "c"}-${shape.cpu}x${shape.memoryGb}`;
const tierOfOwnShape = (shape: SizeShape): CloudTierId | null => CLOUD_TIER_IDS.find((id) => sameShape(TIER_SHAPES[id], shape)) ?? null;
/** A size's place among all: Standard first, then by memory, then by CPU. The order of every list and stepper. */
export const cloudSizeRank = (size: SizeShape): number => (size.type === "vm" ? 1e8 : 0) + size.memoryGb * 1e3 + size.cpu;
const bySize = (a: SizeShape, b: SizeShape): number => cloudSizeRank(a) - cloudSizeRank(b);

export function isCloudTierId(value: unknown): value is CloudTierId {
  return (CLOUD_TIER_IDS as readonly unknown[]).includes(value);
}

/** The shape a size's own id says, or null for any other text. */
function shapeOfOwnId(value: unknown): SizeShape | null {
  const match = typeof value === "string" ? /^(c|vm)-([1-9]\d{0,2})x([1-9]\d{0,3})$/.exec(value) : null;
  return match ? { type: match[1] === "vm" ? "vm" : "default", cpu: Number(match[2]), memoryGb: Number(match[3]) } : null;
}

/** A size's kind, CPU and memory, which its id alone says; no catalog needed. */
export function cloudShapeOfSizeId(id: CloudSizeId): SizeShape {
  return isCloudTierId(id) ? TIER_SHAPES[id] : shapeOfOwnId(id) ?? TIER_SHAPES.small;
}

/** The size a word names, as `CloudSizeId` (`c-4x8` is `medium`); null for any other value. Whether it is offered is the catalog's to say (`cloudTier`). */
export function cloudSizeIdOf(value: unknown): CloudSizeId | null {
  if (isCloudTierId(value)) return value;
  const shape = shapeOfOwnId(value);
  return shape && (tierOfOwnShape(shape) ?? ownSizeIdOf(shape));
}

/** Accept canonical shapes and the familiar spelling variants of named tiers. */
export function cloudRunnerSizeId(value: string): CloudSizeId | null {
  const word = value.trim().toLowerCase();
  const compact = word.replace(/[\s-]+/g, "");
  return isCloudTierId(compact) ? compact : cloudSizeIdOf(word);
}

/**
 * The tier nearest to a size, for a field that must hold one of the four: its
 * own, else the biggest of its kind with no more memory, else that kind's
 * smallest. The server's `nearestTier` gives the same.
 */
export function cloudNearestTier(id: CloudSizeId): CloudTierId {
  if (isCloudTierId(id)) return id;
  const shape = cloudShapeOfSizeId(id);
  const kind = CLOUD_TIER_IDS.filter((tier) => TIER_SHAPES[tier].type === shape.type);
  return kind.filter((tier) => TIER_SHAPES[tier].memoryGb <= shape.memoryGb).at(-1) ?? kind[0]!;
}

/** A size as a record holds it: the nearest tier always, for an app that knows only tiers, and its own id when it has no tier. */
export type CloudSizeFields = { sizeId: CloudTierId; shapeId?: CloudOwnSizeId };

export function cloudSizeFields(id: CloudSizeId): CloudSizeFields {
  return { sizeId: cloudNearestTier(id), ...(isCloudTierId(id) ? {} : { shapeId: id }) };
}

/** The size such a record names: its own id wins over the tier beside it. Null when it names none. */
export function cloudSizeOfFields(fields: { sizeId?: unknown; shapeId?: unknown } | null | undefined): CloudSizeId | null {
  return cloudSizeIdOf(fields?.shapeId) ?? cloudSizeIdOf(fields?.sizeId);
}

/** That size as such a record holds it, to copy from one to another; empty when it names none. */
export function cloudSizeFieldsOf(fields: Parameters<typeof cloudSizeOfFields>[0]): Partial<CloudSizeFields> {
  const size = cloudSizeOfFields(fields);
  return size ? cloudSizeFields(size) : {};
}

/** A size as a resize, a move or a message names it to the server: by its own id, with its tier when it has one (`CloudShapeAsk`). */
export function cloudSizeRequest(id: CloudSizeId): { shapeId: CloudOwnSizeId; sizeId?: CloudTierId } {
  return { shapeId: ownSizeIdOf(cloudShapeOfSizeId(id)), ...(isCloudTierId(id) ? { sizeId: id } : {}) };
}

/** The same for a computer's own shape, whichever sizes a catalog lists. */
export function cloudSizeRequestOfShape(shape: SizeShape): ReturnType<typeof cloudSizeRequest> {
  return cloudSizeRequest(tierOfOwnShape(shape) ?? ownSizeIdOf(shape));
}

/** Every size in this catalog, offered or not, Standard first and smallest first: what a computer may run at. A kind this app doesn't know (a newer server's) is left out. */
export function cloudAllSizes(catalog: Pick<CloudCatalog, "sizes">): CloudTier[] {
  const sizes = (catalog.sizes as CatalogSize[]).filter((size) => Object.hasOwn(CLOUD_KIND_LABELS, size.type));
  const named = sizes.some((size) => isCloudTierId(size.tier));
  return sizes.map((size): CloudTier => {
    const tier = named ? (isCloudTierId(size.tier) ? size.tier : null) : tierOfOwnShape(size);
    const shapeId = ownSizeIdOf(size);
    return {
      id: tier ?? shapeId,
      shapeId,
      label: size.label?.trim() || (tier ? TIER_LABELS[tier] : `${CLOUD_KIND_LABELS[size.type]} ${size.cpu} CPU, ${size.memoryGb} GB`),
      type: size.type,
      cpu: size.cpu,
      memoryGb: size.memoryGb,
      multiplierMilli: size.multiplierMilli,
      adMultiplierMilli: typeof size.adMultiplierMilli === "number" && Number.isFinite(size.adMultiplierMilli) ? size.adMultiplierMilli : null,
      diskMaxGb: typeof size.diskMaxGb === "number" ? size.diskMaxGb : null,
      offered: size.offered ?? tier !== null,
    };
  }).sort(bySize);
}

/** Sizes only a computer that already runs at one keeps (the server's `isLegacySize`): never offered again. */
const LEGACY_SIZE_IDS: ReadonlySet<CloudSizeId> = new Set(["vm-2x4", "vm-4x32"]);

/**
 * The sizes this build knows that an account may be offered, now or later: the
 * server starts to offer one with no app update. For a place with no account
 * at hand, given the built-in catalog; the account's own decides in the end.
 */
export function cloudOfferableSizes(catalog: Pick<CloudCatalog, "sizes">): CloudTier[] {
  return cloudAllSizes(catalog).filter((size) => !LEGACY_SIZE_IDS.has(size.id));
}

/** The sizes this catalog offers, Standard first and smallest first. One it doesn't is left out, so a caller never offers a size the server would refuse. */
export function cloudTiers(catalog: Pick<CloudCatalog, "sizes">): CloudTier[] {
  return cloudAllSizes(catalog).filter((size) => size.offered);
}

/** One offered size by its id, or null when the id is none or the catalog doesn't offer it. */
export function cloudTier(catalog: Pick<CloudCatalog, "sizes">, id: unknown): CloudTier | null {
  const wanted = cloudSizeIdOf(id);
  return wanted ? cloudTiers(catalog).find((tier) => tier.id === wanted) ?? null : null;
}

/** One size by its id, offered or not: to show what a computer or a launch is at, never to pick one. */
export function cloudKnownSize(catalog: Pick<CloudCatalog, "sizes">, id: unknown): CloudTier | null {
  const wanted = cloudSizeIdOf(id);
  return wanted ? cloudAllSizes(catalog).find((tier) => tier.id === wanted) ?? null : null;
}

/** The size a saved pick or a record still means in this catalog: itself, else its nearest tier; null when neither is offered. */
export function cloudOfferedSize(catalog: Pick<CloudCatalog, "sizes">, id: CloudSizeId): CloudTier | null {
  return cloudTier(catalog, id) ?? cloudTier(catalog, cloudNearestTier(id));
}

/** One kind of computer and its steps, smallest first. */
export type CloudSizeKind = { type: CloudTier["type"]; label: string; sizes: CloudTier[] };

/** Sizes by kind, Standard first; a kind with none is left out. */
export function cloudSizeKinds(tiers: readonly CloudTier[]): CloudSizeKind[] {
  return (["default", "vm"] as const).flatMap((type) => {
    const sizes = tiers.filter((tier) => tier.type === type).sort(bySize);
    return sizes.length ? [{ type, label: CLOUD_KIND_LABELS[type], sizes }] : [];
  });
}

/** The step of the other kind a picker lands on when the person switches kind: the smallest with no less memory, else its biggest. */
export function cloudSizeInKind(kind: CloudSizeKind, from: Pick<CloudTier, "memoryGb"> | null): CloudTier {
  return kind.sizes.find((size) => size.memoryGb >= (from?.memoryGb ?? 0)) ?? kind.sizes.at(-1)!;
}

/**
 * The size an agent may ask the person for when a computer of this kind and
 * memory runs out of it: the next step of its own kind, which resizes in place
 * and costs least; else, for a standard one, the smallest full computer with
 * more, which is a move. `sizes`: the ones to pick from (`cloudTiers`). Null: there is none. A computer
 * reports a little under its nominal memory (31.3 of 32 GB), so a bigger size
 * has at least a quarter more than that.
 */
export function cloudSizeWithMoreMemory(type: CloudTier["type"], memoryGb: number, sizes: readonly CloudTier[]): CloudTier | null {
  const bigger = sizes.filter((size) => size.memoryGb > memoryGb * 1.25);
  return bigger.find((size) => size.type === type) ?? bigger.find((size) => size.type === "vm") ?? null;
}

// ---------------------------------------------------------------------------
// A size named in words: `--size`, `--shape`, or `--type` with `--memory`
// ---------------------------------------------------------------------------

/** What the CLI and its callers may name a size by. `size` and `shape` name it alone; `type` and `memoryGb` go together or apart. */
export type CloudSizeAsk = { size?: string | null; shape?: string | null; type?: string | null; memoryGb?: string | number | null };

const KIND_WORDS: Readonly<Record<string, CloudTier["type"]>> = { standard: "default", default: "default", container: "default", full: "vm", vm: "vm" };

/** Whether a word names a kind of computer (`--type standard`, `--type vm`). */
export const isCloudSizeKindWord = (value: string | null | undefined): boolean => Object.hasOwn(KIND_WORDS, value?.trim().toLowerCase() ?? "");

/**
 * An ask as the one word that travels to the brain, which knows the catalog:
 * `medium`, `c-4x16`, `standard`, `full-16gb`, `16gb`; null when nothing was
 * asked. One word in the field that always held a tier, so an older brain
 * refuses a size it can't read and never starts another. Throws a plain Error
 * with the usage for an ask that says two things or none that is a size.
 */
export function cloudSizeWordOf(ask: CloudSizeAsk): string | null {
  const text = (value: string | number | null | undefined): string | null => (value == null ? null : String(value).trim().toLowerCase());
  const [size, shape, type, memory] = [text(ask.size), text(ask.shape), text(ask.type), text(ask.memoryGb)];
  const named = [size !== null ? "--size" : null, shape !== null ? "--shape" : null, type !== null || memory !== null ? "--type and --memory" : null].filter(Boolean);
  if (named.length > 1) throw new Error(`Name the size once: use ${named.slice(0, -1).join(", ")} or ${named.at(-1)}, not both.`);
  if (size !== null) {
    const tier = size.replace(/[\s-]+/g, "");
    if (!isCloudTierId(tier)) throw new Error(`--size must be one of: ${CLOUD_TIER_IDS.join(", ")}. For any other size, use --type standard|full with --memory <GB>.`);
    return tier;
  }
  if (shape !== null) {
    const id = cloudSizeIdOf(shape);
    if (!id || isCloudTierId(shape)) throw new Error("--shape takes a size's own id, like c-4x16 or vm-4x8 (daex cloud status lists them).");
    return id;
  }
  if (type === null && memory === null) return null;
  const kind = type === null ? null : KIND_WORDS[type];
  if (kind === undefined) throw new Error("--type must be standard (a container) or full (a vm).");
  const gb = memory === null ? null : /^([1-9]\d{0,3})(?:\s*gb?)?$/.exec(memory)?.[1];
  if (gb === undefined) throw new Error("--memory takes a whole number of GB, like 16.");
  return [kind === null ? null : kind === "vm" ? "full" : "standard", gb === null ? null : `${gb}gb`].filter(Boolean).join("-");
}

/**
 * How a resize named a size before sizes had ids, and still may: a shape of the
 * computer's own kind, as CPU x GB (`4x8`, `4/8`) or by its label then, where
 * Large was 4 CPU and 16 GB on either kind. Never read as a tier: the tier
 * Large has 8 GB, so an older command would halve a computer's memory.
 */
const OLDER_SHAPE_LABELS: Readonly<Record<string, string>> = { small: "2x4", medium: "4x8", large: "4x16", xlarge: "4x32" };

/** Such a word as the size's own id for a computer of this kind; null for any other word. */
export function cloudOlderShapeId(word: unknown, type: CloudTier["type"]): CloudOwnSizeId | null {
  const text = typeof word === "string" ? word.toLowerCase().replace(/[\s-]+/g, "").replace("/", "x") : "";
  const id = `${type === "vm" ? "vm" : "c"}-${Object.hasOwn(OLDER_SHAPE_LABELS, text) ? OLDER_SHAPE_LABELS[text] : text}`;
  return shapeOfOwnId(id) ? id as CloudOwnSizeId : null;
}

/** Whether a word is one of those (`large`, `X-Large`, `4x8`). */
export const isCloudOlderShapeWord = (word: unknown): boolean => cloudOlderShapeId(word, "default") !== null;

/** The offered size such a word names, or why there is none (one plain sentence that lists what is offered). */
export type CloudSizeAnswer = { size: CloudTier; error: null } | { size: null; error: string };

/**
 * Reads `cloudSizeWordOf`'s word against the catalog. Memory is exact. A kind
 * alone is its smallest size with no less memory than `from`, the computer it
 * is asked for (none for a new one). Memory alone keeps `from`'s kind (a new
 * computer: Standard), else a full computer that has it, the only other way to
 * it. Where one kind has two sizes with that memory, the one with fewer CPUs,
 * but never fewer than `from` has: nobody who asks for memory gives up CPUs
 * unasked.
 */
export function cloudSizeOfWord(catalog: Pick<CloudCatalog, "sizes">, word: unknown, from: CloudTierShape | null = null): CloudSizeAnswer {
  const tiers = cloudTiers(catalog);
  const no = (why: string): CloudSizeAnswer => ({ size: null, error: `${why} Sizes: ${tiers.map((tier) => `${tier.id} (${cloudSizeSpecs(tier)})`).join(", ")}.` });
  const text = typeof word === "string" ? word.trim().toLowerCase() : "";
  const id = cloudSizeIdOf(text);
  if (id) {
    const size = tiers.find((tier) => tier.id === id);
    return size ? { size, error: null } : no(`${BRAND.CLOUD_NAME} doesn't offer that size now (${cloudSizeSpecs(cloudShapeOfSizeId(id))}).`);
  }
  const match = /^(standard|full)?-?(?:([1-9]\d{0,3})gb)?$/.exec(text);
  if (!text || !match || (!match[1] && !match[2])) return no("Pick a size.");
  const type = match[1] ? KIND_WORDS[match[1]]! : null;
  const memoryGb = match[2] ? Number(match[2]) : null;
  const fits = tiers.filter((tier) => (memoryGb === null ? tier.memoryGb >= (from?.memoryGb ?? 0) : tier.memoryGb === memoryGb));
  const own = type ?? cloudTierKindOf(from?.type) ?? "default";
  const ofKind = (kind: CloudTier["type"]) => fits.find((tier) => tier.type === kind && tier.cpu >= (from?.cpu ?? 0)) ?? fits.find((tier) => tier.type === kind);
  const size = ofKind(own) ?? (type === null ? ofKind("vm") : undefined);
  if (size) return { size, error: null };
  const kind = type === null ? "computer" : `${CLOUD_KIND_LABELS[type].toLowerCase()} computer`;
  return no(`${BRAND.CLOUD_NAME} offers no ${kind} with ${memoryGb ?? `at least ${from?.memoryGb ?? 0}`} GB of memory now.`);
}

/** "Its memory goes down from 16 GB to 8 GB.": what every card and answer of a size change says when it does; null when it doesn't, or the memory now is unknown. */
export function cloudMemoryDownText(fromGb: number | null | undefined, to: Pick<CloudTier, "memoryGb">): string | null {
  const from = fromGb == null ? null : Math.round(fromGb);
  return from != null && to.memoryGb < from ? `Its memory goes down from ${from} GB to ${to.memoryGb} GB.` : null;
}

/** "standard, 4 CPU, 16 GB": a size in the CLI's lists and refusals. */
export function cloudSizeSpecs(tier: SizeShape): string {
  return `${CLOUD_KIND_LABELS[tier.type].toLowerCase()}, ${tier.cpu} CPU, ${tier.memoryGb} GB`;
}

/** A size in a list, with its kind: "Large · full computer · 4 CPU · 8 GB", "Standard · 4 CPU · 16 GB". */
export function cloudSizeListLabel(tier: CloudTier): string {
  const kind = tier.type === "vm" ? "full computer" : "standard";
  return `${isCloudTierId(tier.id) ? `${tier.label} · ${kind}` : kind.charAt(0).toUpperCase() + kind.slice(1)} · ${cloudTierShapeLabel(tier)}`;
}

/** A size's name where there is room for one or two words (a button, a chip): "Medium", "Standard 16 GB". */
export function cloudSizeShortLabel(tier: Pick<CloudTier, "id" | "label" | "type" | "memoryGb">): string {
  return isCloudTierId(tier.id) ? tier.label : `${CLOUD_KIND_LABELS[tier.type]} ${tier.memoryGb} GB`;
}

/** That name by the size's id, offered or not, known to this catalog or not. */
export function cloudSizeNameOf(catalog: Pick<CloudCatalog, "sizes">, id: CloudSizeId): string {
  return cloudSizeShortLabel(cloudKnownSize(catalog, id) ?? { id, label: isCloudTierId(id) ? TIER_LABELS[id] : id, ...cloudShapeOfSizeId(id) });
}

/** A size as a computer in a sentence, after "a" or "the": "Medium computer (4 CPU, 8 GB)", "full computer (8 CPU, 32 GB)". */
export function cloudSizeNoun(tier: Pick<CloudTier, "id" | "label" | "type" | "cpu" | "memoryGb">): string {
  const named = isCloudTierId(tier.id) ? tier.label : CLOUD_KIND_LABELS[tier.type].toLowerCase();
  return `${named} computer (${tier.cpu} CPU, ${tier.memoryGb} GB)`;
}

/** A computer's kind and shape, as a tier is found from it. */
export type CloudTierShape = { type: string | null; cpu?: number | null; memoryGb?: number | null };

/**
 * A computer's kind by its type, as the server (`default`, `vm`) or a machine
 * list (`box`, `vm`) writes it. Null for any other (a Mac, a performance
 * computer, a newer server's, none): it is no Linux size of ours.
 */
export function cloudTierKindOf(type: string | null | undefined): CloudTier["type"] | null {
  if (type === "vm") return "vm";
  if (type === "default" || type === "box") return "default";
  return null;
}

/**
 * The size a computer of this shape runs at, among `tiers`, or null when none
 * matches, there is no shape, or its kind has no sizes (`cloudTierKindOf`).
 * Pass `cloudAllSizes` to name what a computer runs at: it may run at a
 * size no longer (or not yet) offered.
 */
export function cloudTierOfShape(shape: CloudTierShape | null, tiers: readonly CloudTier[]): CloudTier | null {
  if (!shape) return null;
  const type = cloudTierKindOf(shape.type);
  return tiers.find((tier) => tier.type === type && tier.cpu === shape.cpu && tier.memoryGb === shape.memoryGb) ?? null;
}

/** The size a DAEX Cloud Linux computer runs at, among `tiers` (`cloudAllSizes` for one no longer offered), or null (no shape, a performance computer). */
export function cloudTierOfMachine(machine: Pick<CloudMachine, "type" | "resources">, tiers: readonly CloudTier[]): CloudTier | null {
  if (!machine.resources) return null;
  return cloudTierOfShape({ type: machine.type, cpu: machine.resources.cpu, memoryGb: machine.resources.memoryGb }, tiers);
}

/** The size's rate from the catalog, in words: "uses no credits" (Small), "uses 2.5 credits an hour". */
export function cloudTierRateLabel(tier: Pick<CloudTier, "multiplierMilli">, words: CloudUnitWords = CLOUD_CREDIT_WORDS): string {
  return words.rate(tier.multiplierMilli / 1000);
}

/**
 * What an agent's start at this size pays, for its card: "uses no credits",
 * "10 credits an hour". The catalog's full rate: only a person's own message
 * or start brings the price with ads (`adProof.ts` on the account server).
 */
export function cloudTierPriceText(tier: Pick<CloudTier, "multiplierMilli">, words: CloudUnitWords = CLOUD_CREDIT_WORDS): string {
  return tier.multiplierMilli > 0 ? words.hourly(tier.multiplierMilli / 1000) : cloudTierRateLabel(tier, words);
}

/** A size as a price line names it. */
type PricedName = Pick<CloudTier, "id" | "label" | "type" | "memoryGb" | "multiplierMilli">;
const capitalized = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A size change's rates, now → after, in one line: "4 credits an hour now →
 * 1 credit an hour on Medium", "0 credits an hour now → 1 credit an hour on Medium".
 * With no size now: "1 credit an hour on Medium"; the size it is already:
 * "Medium now · 1 credit an hour". The desktop's size card and ADE Web use
 * it; the phone writes the same (`CloudBalanceWords.changeRates`).
 */
export function cloudTierChangeRateText(
  from: Pick<CloudTier, "id" | "multiplierMilli"> | null,
  to: PricedName,
  words: CloudUnitWords = CLOUD_CREDIT_WORDS,
): string {
  const after = words.hourly(to.multiplierMilli / 1000);
  if (!from) return capitalized(`${after} on ${cloudSizeShortLabel(to)}`);
  if (from.id === to.id) return `${cloudSizeShortLabel(to)} now · ${after}`;
  return `${capitalized(words.hourly(from.multiplierMilli / 1000))} now → ${after} on ${cloudSizeShortLabel(to)}`;
}

/**
 * An agent's size request, in its card's size row: "1 credit an hour on
 * Medium (4 now)", "0 credits an hour on Small (1 now)", "1 credit an hour on
 * Medium (none now)"; with no size now, "1 credit an hour on Medium".
 */
export function cloudTierRequestRateText(
  from: Pick<CloudTier, "multiplierMilli"> | null,
  to: PricedName,
  words: CloudUnitWords = CLOUD_CREDIT_WORDS,
): string {
  const after = capitalized(`${words.hourly(to.multiplierMilli / 1000)} on ${cloudSizeShortLabel(to)}`);
  if (!from) return after;
  // The number "now" at the same scale as the rate before it (Pricing v3 shows credits x its scale).
  const now = from.multiplierMilli > 0 ? Number(((from.multiplierMilli / 1000) * words.scale).toFixed(2)).toLocaleString("en-US") : "none";
  return `${after} (${now} now)`;
}

/**
 * How long the credits left last at the new size: "418 credits last about
 * 418 h on Medium."; null on a size that never uses them.
 */
export function cloudTierHoursOnText(
  to: PricedName,
  leftMilli: number,
  words: CloudUnitWords = CLOUD_CREDIT_WORDS,
): string | null {
  if (!cloudTierUsesHours(to)) return null;
  const left = words.milli(leftMilli);
  return `${left} ${left.endsWith(" credit") ? "lasts" : "last"} about ${cloudTierHoursAt(to, leftMilli)} on ${cloudSizeShortLabel(to)}.`;
}

/** Whether this size uses the plan's hours: every size but Small, and Small too when the account's catalog rates it (Free, sponsored cards off). */
export function cloudTierUsesHours(tier: Pick<CloudTier, "multiplierMilli">): boolean {
  return tier.multiplierMilli > 0;
}

/** "a Medium", "an X-Large". */
export function cloudSizeWithArticle(label: string): string {
  return `${/^[aeiouxAEIOUX]/.test(label) ? "an" : "a"} ${label}`;
}

/**
 * A month's hours as time on each size that uses them, never as a
 * multiplier: "50 hours on a Medium · 20 on a Large · 12 on an X-Large".
 * Every number is the catalog's (`includedMilli` and each size's rate).
 * Empty when no size uses hours. A plan's line, so only the sizes with a
 * name of their own, and never Small: a plan's Small is unlimited, even when
 * this account's Free Small uses hours.
 */
export function cloudHoursOnSizesLine(includedMilli: number, tiers: readonly CloudTier[], view: CloudAdsView | null = null): string {
  // Pricing v3: one size reads at a glance ("up to 62 hours on a Medium with ads · 50 with no ads"); the price table lists the rest.
  return tiers
    .filter((tier) => isCloudTierId(tier.id) && tier.id !== "small" && cloudTierUsesHours(tier) && (!view || tier.id === "medium"))
    .map((tier, index) => cloudHoursBothText(includedMilli, cloudTierRatePair(tier), view, cloudSizeWithArticle(tier.label), index === 0))
    .join(" · ");
}

/** "2 CPU · 4 GB" for a size row. */
export function cloudTierShapeLabel(tier: Pick<CloudTier, "cpu" | "memoryGb">): string {
  return `${tier.cpu} CPU · ${tier.memoryGb} GB`;
}

/**
 * What a size is for, in plain words: what it can run, and what one hour of
 * work there costs. One source for the dashboard's size cards, the size menu
 * by the prompt box and the iPhone (which mirrors the words).
 *
 * A standard computer runs agents, builds and tests; a full computer adds
 * Docker, the Android emulator and, where the disk is big enough, a Windows VM.
 */
export type CloudTierFacts = {
  /** "2 CPU", "4 GB memory". No disk: it shows only when one computer's disk is nearly full. */
  specs: string[];
  /** One plain line on what it runs. */
  runs: string;
  /** True for a full computer: Docker and the Android emulator. */
  full: boolean;
  /** "Never uses your credits" (Small), "1 hour of work uses 2.5 credits". */
  rateLine: string;
  /** Hours of the plan per hour awake (Medium-hours); 0 for Small. */
  rate: number;
};

/** The disk a Windows VM needs (the `daex-cloud` skill's `windows-vm.md`). */
const WINDOWS_VM_DISK_GB = 48;
const holdsWindowsVm = (tier: Pick<CloudTier, "diskMaxGb">): boolean => tier.diskMaxGb == null || tier.diskMaxGb >= WINDOWS_VM_DISK_GB;

/** What a size runs, by its kind and memory, so a size the server adds has its line too. */
function cloudSizeRuns(tier: Pick<CloudTier, "type" | "memoryGb" | "diskMaxGb">): string {
  if (tier.type === "default") {
    if (tier.memoryGb <= 4) return "Agents, builds and tests";
    if (tier.memoryGb <= 8) return "Bigger builds and test suites";
    return tier.memoryGb <= 16 ? "Big repositories and long test suites" : "The heaviest builds and test suites";
  }
  if (!holdsWindowsVm(tier)) return "Docker and the Android emulator";
  if (tier.memoryGb <= 8) return "Docker, the Android emulator or a Windows VM";
  return tier.memoryGb <= 16 ? "Docker, Android, a Windows VM and heavy builds" : "The heaviest Docker, Android and Windows VM work";
}

/**
 * What a kind is for, under its name in the pickers. Which Full size a Windows
 * VM needs is said only where one that can't hold it is listed too.
 */
export function cloudKindRuns(kind: CloudSizeKind): string {
  if (kind.type === "default") return "Agents, builds and tests";
  return kind.sizes.some((size) => !holdsWindowsVm(size))
    ? "Adds Docker and Android; Windows VMs from Large"
    : "Adds Docker, Android and Windows VMs";
}

/**
 * Whether a size can take a computer whose disk is `diskGb`. A disk never
 * shrinks, so a smaller size whose cap is below it is refused by the server
 * (`holdRefusal`); the pickers say so before anyone clicks. A computer from
 * before a cap came down keeps its disk at a size of its own kind with no less
 * memory, and the legacy 4 CPU / 32 GB full computer keeps it down to X-Large
 * (matching the server's `keepsItsDisk`). An unknown disk or cap counts as
 * fitting; an unknown shape doesn't keep a disk over the cap.
 */
export function cloudTierHoldsDisk(
  tier: Pick<CloudTier, "id" | "type" | "memoryGb" | "diskMaxGb">,
  diskGb: number | null | undefined,
  from: CloudTierShape | null = null,
): boolean {
  if (diskGb == null || tier.diskMaxGb == null || tier.diskMaxGb >= diskGb) return true;
  if (!from || from.memoryGb == null) return false;
  const fromKind = cloudTierKindOf(from.type);
  if (fromKind !== tier.type) return false;
  if (tier.memoryGb >= from.memoryGb) return true;
  return tier.id === "xlarge" && fromKind === "vm" && from.cpu === 4 && from.memoryGb === 32;
}

export function cloudTierFacts(tier: CloudTier, words: CloudUnitWords = CLOUD_CREDIT_WORDS): CloudTierFacts {
  const rate = tier.multiplierMilli / 1000;
  return {
    specs: [
      `${tier.cpu} CPU`,
      `${tier.memoryGb} GB memory`,
      // Every size: the template ships the lane screen's packages for each kind.
      "A desktop screen the agent can use",
    ],
    runs: cloudSizeRuns(tier),
    full: tier.type === "vm",
    rateLine: words.rateLine(rate),
    rate,
  };
}

/**
 * "41 h", "7.5 h": how long `leftMilli` hours last at this size, rounded down,
 * to a tenth under 10 h and to whole hours from 10 up. "Unlimited" for Small,
 * which never uses hours. Every surface that shows this number uses it, and
 * adds its own words.
 */
export function cloudTierHoursAt(tier: Pick<CloudTier, "multiplierMilli">, leftMilli: number): string {
  if (!cloudTierUsesHours(tier)) return "Unlimited";
  const hours = Math.max(0, leftMilli) / tier.multiplierMilli;
  const shown = hours >= 10 ? Math.floor(hours) : Math.floor(hours * 10) / 10;
  return `${shown.toLocaleString("en-US")} h`;
}

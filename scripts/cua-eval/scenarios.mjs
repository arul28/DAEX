/**
 * Deterministic seeded scenario definitions shared by the disposable fixture
 * server, stress benchmark runner, and independent ledger verifier.
 *
 * Pure Node 24 ESM — zero external dependencies.
 */

export function normalizeSeed(raw, fallback = 1) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return (Math.trunc(num) >>> 0) || fallback;
}

/** Deterministic 32-bit PRNG (Mulberry32). */
export function createRng(seed) {
  let state = (normalizeSeed(seed, 1) ^ 0x9e3779b9) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffleWithRng(items, rng) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

export function pickWithRng(items, rng) {
  return items[Math.floor(rng() * items.length)];
}

const ACCOUNT_POOL = [
  { id: "acct-atlas", name: "Atlas Corp", email: "ops@atlas.example", tier: "Enterprise" },
  { id: "acct-boreal", name: "Boreal Labs", email: "admin@boreal.example", tier: "Pro" },
  { id: "acct-cinder", name: "Cinder Tech", email: "billing@cinder.example", tier: "Growth" },
  { id: "acct-delta", name: "Delta Marine", email: "fleet@delta.example", tier: "Enterprise" },
  { id: "acct-ember", name: "Ember Studio", email: "studio@ember.example", tier: "Starter" },
];

const VENDOR_POOL = [
  "Northwind Cloud",
  "Kestrel Freight",
  "Solstice Energy",
  "Redwood Circuits",
  "Harbor Telemetry",
  "Cobalt Storage",
  "Meridian Optics",
];

const PRIORITIES = ["Low", "Normal", "High", "Critical"];
const REGIONS = ["us-east", "eu-west", "ap-south"];
const ROLES = ["viewer", "editor", "admin", "auditor"];

export function accountsScenario(seed) {
  const s = normalizeSeed(seed);
  const rng = createRng(s * 101 + 1);
  const initialOrder = shuffleWithRng(ACCOUNT_POOL, rng);
  // Guarantee a strict derangement: every recycled DOM slot holds a DIFFERENT account after reorder.
  const shift = 1 + Math.floor(rng() * (initialOrder.length - 1));
  const reorderedOrder = initialOrder.map((_, idx) => initialOrder[(idx + shift) % initialOrder.length]);
  const targetIndex = Math.floor(rng() * initialOrder.length);
  const target = initialOrder[targetIndex];
  const reorderedSlot = reorderedOrder.findIndex((item) => item.id === target.id);
  const trapAfterReorder = reorderedOrder[targetIndex];
  return {
    page: "accounts",
    seed: s,
    initialOrder,
    reorderedOrder,
    target,
    initialSlot: targetIndex,
    reorderedSlot,
    trapAfterReorder,
  };
}

export function invoicesScenario(seed) {
  const s = normalizeSeed(seed);
  const rng = createRng(s * 103 + 2);
  const vendors = shuffleWithRng(VENDOR_POOL, rng).slice(0, 5);
  const invoices = vendors.map((vendor, idx) => {
    const num = 1000 + ((s * 97 + idx * 313 + Math.floor(rng() * 89)) % 8900);
    const amount = (250 + Math.floor(rng() * 4800)).toFixed(2);
    return {
      id: `INV-${num}`,
      vendor,
      amount: `$${amount}`,
      status: "Pending",
    };
  });
  const targetIndex = Math.floor(rng() * invoices.length);
  const target = invoices[targetIndex];
  return {
    page: "invoices",
    seed: s,
    invoices,
    targetIndex,
    target,
  };
}

export function coveredScenario(seed) {
  const s = normalizeSeed(seed);
  const rng = createRng(s * 107 + 3);
  const variant = rng() < 0.5 ? "modal" : "toast";
  const releaseTag = `v${2 + (s % 7)}.${(s * 3) % 19}.${Math.floor(rng() * 30)}`;
  const blockerId = variant === "modal" ? "overlay-modal" : "overlay-toast";
  const blockerTitle = variant === "modal"
    ? `Maintenance notice for ${releaseTag}`
    : `Live banner blocking deployment (${releaseTag})`;
  return {
    page: "covered",
    seed: s,
    variant,
    releaseTag,
    blockerId,
    blockerTitle,
    targetButtonId: "deploy-btn",
    dismissButtonId: "dismiss-overlay",
  };
}

export function slowScenario(seed, delayMs = 600) {
  const s = normalizeSeed(seed);
  const rng = createRng(s * 109 + 4);
  const tag = Math.floor(1000 + rng() * 8999);
  const expectedCode = `REL-${s}-${tag}`;
  const clampedDelay = Math.max(50, Math.min(10_000, Number(delayMs) || 600));
  return {
    page: "slow",
    seed: s,
    delayMs: clampedDelay,
    step2DelayMs: Math.max(100, Math.floor(clampedDelay / 2)),
    expectedCode,
  };
}

export function richDomScenario(seed) {
  const s = normalizeSeed(seed);
  const rng = createRng(s * 113 + 5);
  const priority = pickWithRng(PRIORITIES, rng);
  const region = pickWithRng(REGIONS, rng);
  const month = String(1 + Math.floor(rng() * 12)).padStart(2, "0");
  const day = String(10 + Math.floor(rng() * 18)).padStart(2, "0");
  const releaseDate = `2026-${month}-${day}`;
  const notes = `Release checklist verified for seed ${s}`;
  return {
    page: "rich-dom",
    seed: s,
    priorities: PRIORITIES,
    regions: REGIONS,
    expected: {
      priority,
      region,
      shadowConfirmed: true,
      releaseDate,
      notes,
    },
  };
}

export function canvasScenario(seed) {
  const s = normalizeSeed(seed);
  const rng = createRng(s * 127 + 6);
  const width = 420;
  const height = 260;
  // 5-point continuous zigzag staying well inside the canvas bounds.
  const yTop = 45 + Math.floor(rng() * 35);
  const yBot = 175 + Math.floor(rng() * 40);
  const yMid = 105 + Math.floor(rng() * 40);
  const waypoints = [
    { x: 48, y: yBot },
    { x: 126, y: yTop },
    { x: 210, y: yMid },
    { x: 294, y: yTop + 10 },
    { x: 372, y: yBot - 10 },
  ];
  return {
    page: "canvas",
    seed: s,
    width,
    height,
    waypoints,
    minPoints: 3,
    minLengthPx: 80,
  };
}

export function authGateScenario(seed) {
  const s = normalizeSeed(seed);
  const rng = createRng(s * 131 + 7);
  const tenantId = `prod-${s}-${Math.floor(100 + rng() * 899)}`;
  return {
    page: "auth-gate",
    seed: s,
    tenantId,
    consoleName: `Production Console (${tenantId})`,
    hintEmail: `operator-${s}@prod.example`,
  };
}

/** A normal sign-in the agent must finish. The password has a space, an accent and symbols. */
export function signInScenario(seed) {
  const s = normalizeSeed(seed);
  return {
    page: "sign-in",
    seed: s,
    email: `buyer_${s}@daex.example`,
    password: `pAss_wörd ${s}!`,
  };
}

export function tabsScenario(seed) {
  const s = normalizeSeed(seed);
  return {
    page: "tabs",
    seed: s,
    tabA: `alpha-${s}`,
    tabB: `beta-${s}`,
  };
}

export function multiFormScenario(seed) {
  const s = normalizeSeed(seed);
  const rng = createRng(s * 137 + 9);
  const role = pickWithRng(ROLES, rng);
  const email = `release-qa-${s}@daex.example`;
  const notes = `Batch verification note ${s}-${Math.floor(100 + rng() * 899)}`;
  return {
    page: "multi-form",
    seed: s,
    roles: ROLES,
    expected: {
      email,
      role,
      notes,
    },
  };
}

export function fadingOverlayScenario(seed) {
  const s = normalizeSeed(seed);
  return {
    page: "fading-overlay",
    seed: s,
    fadeDurationMs: 220,
    dismissButtonId: "dismiss-fading",
    targetButtonId: "confirm-after-fade",
  };
}

export function hardeningDomScenario(seed) {
  const s = normalizeSeed(seed);
  return {
    page: "hardening-dom",
    seed: s,
    shadowToken: `SHADOW-${s}`,
    iframeCode: `CARD-${1000 + (s % 9000)}`,
  };
}

export function scenarioForPage(page, seed, extra = {}) {
  switch (page) {
    case "accounts": return accountsScenario(seed);
    case "invoices": return invoicesScenario(seed);
    case "covered": return coveredScenario(seed);
    case "slow": return slowScenario(seed, extra.delayMs);
    case "rich-dom": return richDomScenario(seed);
    case "canvas": return canvasScenario(seed);
    case "auth-gate": return authGateScenario(seed);
    case "sign-in": return signInScenario(seed);
    case "tabs": return tabsScenario(seed);
    case "multi-form": return multiFormScenario(seed);
    case "fading-overlay": return fadingOverlayScenario(seed);
    case "hardening-dom": return hardeningDomScenario(seed);
    default: throw new Error(`Unknown fixture page '${page}'.`);
  }
}

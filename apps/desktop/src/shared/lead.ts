/**
 * DAEX Leads: full-power coordinating Work chats with an interactive
 * `open-bot-avatar` identity, tucked managed lanes, quiet background wakes,
 * and milestone-aware child reporting.
 *
 * Pure module — runs in desktop main, renderer, web client, and ade-cli with
 * zero runtime dependencies.
 */

export const SESSION_LEAD_SCHEMA_VERSION = 1 as const;

/** Minimum number of managed cross-lane children before offering the one-click Lead promotion card. */
export const LEAD_PROMOTION_MANAGED_THRESHOLD = 3;

export const LEAD_AVATAR_MATERIALS = ["flat", "fluffy", "glass"] as const;
export type LeadAvatarMaterial = (typeof LEAD_AVATAR_MATERIALS)[number];

export const LEAD_CHILD_REPORT_MODES = ["on_milestone", "immediate"] as const;
export type LeadChildReportMode = (typeof LEAD_CHILD_REPORT_MODES)[number];

/**
 * `open-bot-avatar` v1 geometry contract.
 * Coordinates live in a fixed `0 0 100 100` viewBox; `body.path` is one
 * monochrome SVG path using only `M L H V C S Q T A Z` commands.
 */
export type LeadAvatarSpec = {
  version: 1;
  id: string;
  name: string;
  body: {
    path: string;
  };
  eyes: {
    x: number;
    y: number;
    spacing: number;
    scale: number;
  };
};

export type LeadAvatarConfig = {
  /** Validated `open-bot-avatar` v1 geometry. Null falls back to a deterministic preset. */
  definition: LeadAvatarSpec | null;
  /** CSS hex body color (e.g. `#ff6a1a`). */
  color: string;
  /** Optional eye color override (CSS hex). */
  eyeColor?: string | null;
  /** Surface finish: `flat`, `fluffy`, or `glass`. */
  material: LeadAvatarMaterial;
  /** Optional description prompt used to generate this avatar. */
  prompt?: string | null;
  /** True while the helper model is currently generating/regenerating the avatar. */
  generating?: boolean;
  /** ISO timestamp of the automatic avatar upgrade, which runs once per Lead. */
  autoUpgradedAt?: string | null;
  /** True once the user picked or edited this avatar; automatic upgrades then leave it alone. */
  manuallyCustomized?: boolean;
};

export type SessionLeadConfig = {
  v: 1;
  /** ISO timestamp when this session became a Lead. */
  promotedAt: string;
  /** Interactive `open-bot-avatar` configuration. */
  avatar: LeadAvatarConfig;
  /**
   * When true (default), relayed/background wakes (child completions, PR
   * watches, scheduled wakes) run in quiet intercom mode: internal coordination
   * prose and tool calls fold into a compact activity row, and only explicit
   * user updates (`update_user`) or questions/cards surface as chat bubbles.
   * Direct user messages always receive normal replies.
   */
  quietBackgroundWakes: boolean;
  /**
   * Default reporting policy for managed children of this Lead:
   * - `on_milestone` (default): intermediate turns where the child still has an
   *   active continuation (PR watch, scheduled wake, running background job) stay
   *   quiet automatically unless the child explicitly alerts the Lead.
   * - `immediate`: every child turn end wakes the Lead (still burst-coalesced).
   */
  childReportMode: LeadChildReportMode;
};

export type LeadColorPreset = {
  id: string;
  label: string;
  hex: string;
  eyeColor?: string;
};

/** Vibrant Grok-style palette curated for both dark and light themes. */
export const LEAD_AVATAR_COLOR_PALETTE: readonly LeadColorPreset[] = [
  { id: "tangerine", label: "Tangerine", hex: "#ff6a1a" },
  { id: "mint", label: "Mint", hex: "#3ecf8e" },
  { id: "sky", label: "Sky", hex: "#38bdf8" },
  { id: "violet", label: "Violet", hex: "#8b5cf6" },
  { id: "coral", label: "Coral", hex: "#ff5470" },
  { id: "amber", label: "Amber", hex: "#f59e0b" },
  { id: "teal", label: "Teal", hex: "#14b8a6" },
  { id: "indigo", label: "Indigo", hex: "#6366f1" },
  { id: "snow", label: "Snow", hex: "#f1f5f9", eyeColor: "#151515" },
  { id: "cocoa", label: "Cocoa", hex: "#a47148" },
] as const;

export const DEFAULT_LEAD_AVATAR_MATERIAL: LeadAvatarMaterial = "fluffy";
export const DEFAULT_LEAD_AVATAR_COLOR = "#ff6a1a";
export const DEFAULT_LEAD_AVATAR_EYE_COLOR = "#151515";

export type LeadAvatarCatalogCategory = "build" | "systems" | "product" | "vibe";

export type LeadAvatarCatalogItem = {
  spec: LeadAvatarSpec;
  /** Body color that suits the object, used until the user picks one. */
  defaultColor: string;
  eyeColor?: string;
  /** What kind of work it stands for. Jev reads this to choose. */
  meaning: string;
  /** Lowercase words and phrases for `matchLeadPresetLocally`. */
  keywords: readonly string[];
  category: LeadAvatarCatalogCategory;
};

/**
 * Built-in `open-bot-avatar` v1 characters: the seven official starters plus
 * DAEX's own. `lead.test.ts` runs each through the engine's validator and its
 * face-room rules (enlarged eyes, 4.5 units of clearance, winding, safe area).
 */
export const LEAD_AVATAR_CATALOG: readonly LeadAvatarCatalogItem[] = [
  // Build: code, shipping and quality
  {
    spec: {
      version: 1,
      id: "rocket",
      name: "Rocket",
      body: { path: "M47.5 9.5Q50 7 52.5 9.5C66 20 73 34 73 51C73 62 70 71 66 78L34 78C30 71 27 62 27 51C27 34 34 20 47.5 9.5ZM31 50C19 55 12 65 12 77C12 81 15 82.5 18 80.5L36 71ZM69 50L64 71L82 80.5C85 82.5 88 81 88 77C88 65 81 55 69 50ZM43 72L57 72A5 5 0 0 1 62 77L62 84A5 5 0 0 1 57 89L43 89A5 5 0 0 1 38 84L38 77A5 5 0 0 1 43 72Z" },
      eyes: { x: 50, y: 46, spacing: 15, scale: 1.05 },
    },
    defaultColor: "#3b9dff",
    meaning: "Shipping, launching or releasing a product or feature",
    keywords: ["ship", "shipping", "launch", "release", "rollout", "publish", "mvp", "testflight", "app store", "go live"],
    category: "build",
  },
  {
    spec: {
      version: 1,
      id: "lightning",
      name: "Lightning",
      body: { path: "M39.7 12.5Q42 8 47 8L68 8Q74 8 71.8 13.6L65.1 30.2Q64 33 67 33L81 33Q87 33 83.3 37.7L43.7 87.3Q40 92 41.2 86.1L45.4 65.9Q46 63 43 63L20 63Q14 63 16.7 57.7Z" },
      eyes: { x: 48, y: 47, spacing: 15, scale: 1 },
    },
    defaultColor: "#facc15",
    meaning: "Performance, speed, latency and optimization",
    keywords: ["performance", "perf", "speed", "fast", "faster", "latency", "slow", "lag", "optimize", "optimization", "cache", "caching", "startup", "memory", "cpu", "bolt"],
    category: "build",
  },
  {
    spec: {
      version: 1,
      id: "flame",
      name: "Flame",
      body: { path: "M50.5 9.2C52 7.4 54.5 7.6 55.8 9.6C63 21 82 35 82 60C82 78.5 68 91 50 91C32 91 18 78.5 18 60C18 48 23 39.5 29.2 33C30.8 31.4 33 31.8 33.8 33.8C35.2 37.5 37.2 40.2 40.5 41.5C46.5 33.5 48.5 21 50.5 9.2Z" },
      eyes: { x: 50, y: 65, spacing: 17, scale: 1.15 },
    },
    defaultColor: "#ff6a1a",
    meaning: "Hotfixes, deploys, incidents and urgent work",
    keywords: ["fire", "hotfix", "deploy", "deployment", "urgent", "incident", "outage", "emergency", "rollback", "p0"],
    category: "build",
  },
  {
    spec: {
      version: 1,
      id: "flask",
      name: "Flask",
      body: { path: "M34 14Q34 9 39 9L61 9Q66 9 66 14L66 17Q66 21 63 21L62 21Q60 21 60 23L60 30Q60 38 64.6 44.5L85 73.3Q89 79 84.6 84.4L84.5 84.5Q80 90 72 90L28 90Q20 90 15.5 84.5L15.4 84.4Q11 79 15 73.3L35.4 44.5Q40 38 40 30L40 23Q40 21 38 21L37 21Q34 21 34 17Z" },
      eyes: { x: 50, y: 70, spacing: 16, scale: 1.05 },
    },
    defaultColor: "#22d3a6",
    meaning: "Testing, QA, evals and experiments",
    keywords: ["test", "qa", "eval", "evaluation", "experiment", "validate", "validation", "verify", "e2e", "vitest", "lab", "research", "spike", "a/b"],
    category: "build",
  },
  {
    spec: {
      version: 1,
      id: "bug",
      name: "Bug",
      body: { path: "M20 58A30 31 0 1 1 80 58A30 31 0 1 1 20 58ZM33 27A17 14 0 1 1 67 27A17 14 0 1 1 33 27ZM40.1 20.3L32.1 13.8A3 3 0 0 1 35.9 9.2L43.9 15.7A3 3 0 0 1 40.1 20.3ZM56.1 15.7L64.1 9.2A3 3 0 0 1 67.9 13.8L59.9 20.3A3 3 0 0 1 56.1 15.7ZM24.2 47.1L11.7 40.1A3.6 3.6 0 0 1 15.3 33.9L27.8 40.9A3.6 3.6 0 0 1 24.2 47.1ZM24.3 63.6L12.3 64.6A3.6 3.6 0 0 1 11.7 57.4L23.7 56.4A3.6 3.6 0 0 1 24.3 63.6ZM30 77L18 85A3.6 3.6 0 0 1 14 79L26 71A3.6 3.6 0 0 1 30 77ZM72.2 40.9L84.7 33.9A3.6 3.6 0 0 1 88.3 40.1L75.8 47.1A3.6 3.6 0 0 1 72.2 40.9ZM76.3 56.4L88.3 57.4A3.6 3.6 0 0 1 87.7 64.6L75.7 63.6A3.6 3.6 0 0 1 76.3 56.4ZM74 71L86 79A3.6 3.6 0 0 1 82 85L70 77A3.6 3.6 0 0 1 74 71Z" },
      eyes: { x: 50, y: 56, spacing: 17, scale: 1.1 },
    },
    defaultColor: "#ff5470",
    meaning: "Debugging, crashes, regressions and bug fixes",
    keywords: ["debug", "debugging", "fix", "crash", "error", "regression", "broken", "flaky", "triage", "sentry", "issue"],
    category: "build",
  },
  {
    spec: {
      version: 1,
      id: "terminal",
      name: "Terminal",
      body: { path: "M21 14L79 14A12 12 0 0 1 91 26L91 74A12 12 0 0 1 79 86L21 86A12 12 0 0 1 9 74L9 26A12 12 0 0 1 21 14ZM19.5 61.5L27 67L19.5 72.5A2.6 2.6 0 0 0 22.5 76.7L32.8 69.1A2.6 2.6 0 0 0 32.8 64.9L22.5 57.3A2.6 2.6 0 0 0 19.5 61.5ZM40 71.5A2.7 2.7 0 0 0 40 76.9L54 76.9A2.7 2.7 0 0 0 54 71.5Z" },
      eyes: { x: 50, y: 38, spacing: 18, scale: 1.2 },
    },
    defaultColor: "#2dd4bf",
    meaning: "Command line, shell, scripts and terminal tools",
    keywords: ["cli", "shell", "tui", "console", "command", "script", "bash", "zsh", "tmux", "pty", "command line"],
    category: "build",
  },
  {
    spec: {
      version: 1,
      id: "wrench",
      name: "Wrench",
      body: { path: "M37 65Q37 60 42 60L58 60Q63 60 63 65L63 80Q63 92 51 92L49 92Q37 92 37 80ZM29.1 12.4Q34 9 35.2 14.9L36.8 22.1Q38 28 44 28L56 28Q62 28 63.2 22.1L64.8 14.9Q66 9 70.9 12.4L74 14.5Q82 20 83.8 29.8L84 31Q86 42 81 52L81 52Q76 62 68 66.5L67 67.1Q60 71 52 71L48 71Q40 71 33 67.1L32 66.5Q24 62 19 52L19 52Q14 42 16 31L16.2 29.8Q18 20 26 14.5Z" },
      eyes: { x: 50, y: 47, spacing: 16, scale: 1.05 },
    },
    defaultColor: "#94a3b8",
    meaning: "Refactoring, repair, maintenance and developer tooling",
    keywords: ["refactor", "refactoring", "cleanup", "maintenance", "tooling", "tool", "repair", "simplify", "chore", "debt", "migrate", "migration", "upgrade", "tech debt"],
    category: "build",
  },
  {
    spec: {
      version: 1,
      id: "gear",
      name: "Gear",
      body: { path: "M39.3 19.7Q42.3 18.4 42.5 15.2L42.7 12.3Q43 9.1 46.2 9.1L53.8 9.1Q57 9.1 57.3 12.3L57.5 15.2Q57.7 18.4 60.7 19.7L63.9 21Q66.9 22.2 69.3 20.1L71.5 18.2Q74 16.1 76.2 18.4L81.6 23.8Q83.9 26 81.8 28.5L79.9 30.7Q77.8 33.1 79 36.1L80.3 39.3Q81.6 42.3 84.8 42.5L87.7 42.7Q90.9 43 90.9 46.2L90.9 53.8Q90.9 57 87.7 57.3L84.8 57.5Q81.6 57.7 80.3 60.7L79 63.9Q77.8 66.9 79.9 69.3L81.8 71.5Q83.9 74 81.6 76.2L76.2 81.6Q74 83.9 71.5 81.8L69.3 79.9Q66.9 77.8 63.9 79L60.7 80.3Q57.7 81.6 57.5 84.8L57.3 87.7Q57 90.9 53.8 90.9L46.2 90.9Q43 90.9 42.7 87.7L42.5 84.8Q42.3 81.6 39.3 80.3L36.1 79Q33.1 77.8 30.7 79.9L28.5 81.8Q26 83.9 23.8 81.6L18.4 76.2Q16.1 74 18.2 71.5L20.1 69.3Q22.2 66.9 21 63.9L19.7 60.7Q18.4 57.7 15.2 57.5L12.3 57.3Q9.1 57 9.1 53.8L9.1 46.2Q9.1 43 12.3 42.7L15.2 42.5Q18.4 42.3 19.7 39.3L21 36.1Q22.2 33.1 20.1 30.7L18.2 28.5Q16.1 26 18.4 23.8L23.8 18.4Q26 16.1 28.5 18.2L30.7 20.1Q33.1 22.2 36.1 21Z" },
      eyes: { x: 50, y: 49, spacing: 17, scale: 1.15 },
    },
    defaultColor: "#8b9cf6",
    meaning: "Settings, configuration, CI and automation",
    keywords: ["settings", "setting", "config", "configuration", "preferences", "ci", "pipeline", "automation", "automate", "workflow", "build", "infra", "devops"],
    category: "build",
  },
  {
    spec: {
      version: 1,
      id: "chip",
      name: "Chip",
      body: { path: "M21 24.5Q21 21 24.5 21L26.5 21Q28 21 28 19.5L28 13Q28 10 31 10L35 10Q38 10 38 13L38 19.5Q38 21 39.5 21L43.5 21Q45 21 45 19.5L45 13Q45 10 48 10L52 10Q55 10 55 13L55 19.5Q55 21 56.5 21L60.5 21Q62 21 62 19.5L62 13Q62 10 65 10L69 10Q72 10 72 13L72 19.5Q72 21 73.5 21L75.5 21Q79 21 79 24.5L79 26.5Q79 28 80.5 28L87 28Q90 28 90 31L90 35Q90 38 87 38L80.5 38Q79 38 79 39.5L79 43.5Q79 45 80.5 45L87 45Q90 45 90 48L90 52Q90 55 87 55L80.5 55Q79 55 79 56.5L79 60.5Q79 62 80.5 62L87 62Q90 62 90 65L90 69Q90 72 87 72L80.5 72Q79 72 79 73.5L79 75.5Q79 79 75.5 79L73.5 79Q72 79 72 80.5L72 87Q72 90 69 90L65 90Q62 90 62 87L62 80.5Q62 79 60.5 79L56.5 79Q55 79 55 80.5L55 87Q55 90 52 90L48 90Q45 90 45 87L45 80.5Q45 79 43.5 79L39.5 79Q38 79 38 80.5L38 87Q38 90 35 90L31 90Q28 90 28 87L28 80.5Q28 79 26.5 79L24.5 79Q21 79 21 75.5L21 73.5Q21 72 19.5 72L13 72Q10 72 10 69L10 65Q10 62 13 62L19.5 62Q21 62 21 60.5L21 56.5Q21 55 19.5 55L13 55Q10 55 10 52L10 48Q10 45 13 45L19.5 45Q21 45 21 43.5L21 39.5Q21 38 19.5 38L13 38Q10 38 10 35L10 31Q10 28 13 28L19.5 28Q21 28 21 26.5Z" },
      eyes: { x: 50, y: 49, spacing: 17, scale: 1.1 },
    },
    defaultColor: "#38bdf8",
    meaning: "Architecture, engines, SDKs, code and low-level runtime",
    keywords: ["code", "coding", "architecture", "engine", "sdk", "runtime", "kernel", "core", "compiler", "library", "module", "typescript", "rust", "hardware", "firmware", "code brackets"],
    category: "build",
  },
  // Systems: infrastructure, data and access
  {
    spec: {
      version: 1,
      id: "cloud",
      name: "Cloud",
      body: { path: "M26 78C15 78 8.5 70 8.5 61C8.5 52 14.5 45.5 23 44C24 30 34.5 21 48 21C59 21 68 27.5 71.5 37.5C83 37.5 91.5 46.5 91.5 57.5C91.5 69 83 78 71.5 78Z" },
      eyes: { x: 50, y: 55, spacing: 17, scale: 1.15 },
    },
    defaultColor: "#7cc7ff",
    meaning: "Cloud, hosting, servers and backend infrastructure",
    keywords: ["hosting", "server", "serverless", "backend", "aws", "gcp", "azure", "cloudflare", "worker", "infrastructure", "kubernetes", "docker", "vm"],
    category: "systems",
  },
  {
    spec: {
      version: 1,
      id: "database",
      name: "Database",
      body: { path: "M26 9L74 9A10 10 0 0 1 84 19L84 28A10 10 0 0 1 74 38L26 38A10 10 0 0 1 16 28L16 19A10 10 0 0 1 26 9ZM26 34.5L74 34.5A10 10 0 0 1 84 44.5L84 55.5A10 10 0 0 1 74 65.5L26 65.5A10 10 0 0 1 16 55.5L16 44.5A10 10 0 0 1 26 34.5ZM26 62L74 62A10 10 0 0 1 84 72L84 81A10 10 0 0 1 74 91L26 91A10 10 0 0 1 16 81L16 72A10 10 0 0 1 26 62Z" },
      eyes: { x: 50, y: 49, spacing: 17, scale: 1.1 },
    },
    defaultColor: "#5b8def",
    meaning: "Databases, storage, SQLite and data sync",
    keywords: ["db", "storage", "sqlite", "sql", "postgres", "supabase", "sync", "replication", "schema", "data", "query", "crdt", "backup"],
    category: "systems",
  },
  {
    spec: {
      version: 1,
      id: "shield",
      name: "Shield",
      body: { path: "M47 11.2Q50 9.5 53 11.2C62 16.5 71 19 80.5 19.5Q85 20 85 24.5L85 50C85 70 70 82.5 52.5 89.8Q50 90.8 47.5 89.8C30 82.5 15 70 15 50L15 24.5Q15 20 19.5 19.5C29 19 38 16.5 47 11.2Z" },
      eyes: { x: 50, y: 46, spacing: 17, scale: 1.15 },
    },
    defaultColor: "#3ecf8e",
    meaning: "Security, privacy, safety and protection",
    keywords: ["security", "secure", "privacy", "safety", "vulnerability", "audit", "permission", "permissions", "protect", "sandbox", "hardening", "threat"],
    category: "systems",
  },
  {
    spec: {
      version: 1,
      id: "lock",
      name: "Lock",
      body: { path: "M28 42L72 42A13 13 0 0 1 85 55L85 77A13 13 0 0 1 72 90L28 90A13 13 0 0 1 15 77L15 55A13 13 0 0 1 28 42ZM27 50L27 32A23 23 0 0 1 73 32L73 50ZM38 45L62 45L62 32A12 12 0 0 0 38 32Z" },
      eyes: { x: 50, y: 65, spacing: 17, scale: 1.15 },
    },
    defaultColor: "#f5b83d",
    meaning: "Authentication, sign-in, secrets and access control",
    keywords: ["auth", "authentication", "authorization", "login", "signin", "signup", "secret", "secrets", "password", "credentials", "encryption", "sso", "sign in"],
    category: "systems",
  },
  {
    spec: {
      version: 1,
      id: "key",
      name: "Key",
      body: { path: "M8 50A28 28 0 1 1 64 50A28 28 0 1 1 8 50ZM12.1 50A4.4 4.4 0 1 0 20.9 50A4.4 4.4 0 1 0 12.1 50ZM58 44.5Q58 42.5 60 42.5L82 42.5Q87 42.5 89.5 46.3L89.5 46.3Q92 50 89.5 53.8L89.5 53.8Q87 57.5 82 57.5L60 57.5Q58 57.5 58 55.5ZM68 53Q68 52 69 52L75 52Q76 52 76 53L76 66Q76 69 73 69L71 69Q68 69 68 66ZM80 53Q80 52 81 52L87 52Q88 52 88 53L88 63Q88 66 85 66L83 66Q80 66 80 63Z" },
      eyes: { x: 41.5, y: 49, spacing: 14, scale: 1 },
    },
    defaultColor: "#fbbf24",
    meaning: "API keys, OAuth, tokens and licenses",
    keywords: ["apikey", "oauth", "token", "tokens", "license", "passkey", "byok", "api key", "api keys"],
    category: "systems",
  },
  {
    spec: {
      version: 1,
      id: "radar",
      name: "Radar",
      body: { path: "M17.5 20.5C14.5 18.5 11.5 20.5 11 24C6 52 25 75 52 75C64 75 74.5 70.5 81.5 63.5C84 61 83.5 57.8 80.5 56C72 51 66 47 58 39.5C46 30 30 27 17.5 20.5ZM39.2 70.9Q40 68 43 68L57 68Q60 68 60.8 70.9L64.7 85.2Q66 90 61 90L39 90Q34 90 35.3 85.2ZM55.1 39.9L69.1 20.9A3.6 3.6 0 0 1 74.9 25.1L60.9 44.1A3.6 3.6 0 0 1 55.1 39.9ZM67 19A8 8 0 1 1 83 19A8 8 0 1 1 67 19Z" },
      eyes: { x: 42, y: 54, spacing: 15, scale: 1 },
    },
    defaultColor: "#34d399",
    meaning: "Scouts, monitoring, reliability and observability",
    keywords: ["scout", "scouts", "monitoring", "monitor", "reliability", "observability", "uptime", "telemetry", "logging", "logs", "watch", "tracking", "satellite", "signal"],
    category: "systems",
  },
  {
    spec: {
      version: 1,
      id: "magnet",
      name: "Magnet",
      body: { path: "M10 14Q10 10 14 10L36 10Q40 10 40 14L40 23Q40 25 38.5 25L38 25Q37 25 37 26L37 29Q37 33 40 38L40 38Q43 43 50 43L50 43Q57 43 60 38L60 38Q63 33 63 29L63 26Q63 25 62 25L61.5 25Q60 25 60 23L60 14Q60 10 64 10L86 10Q90 10 90 14L90 23Q90 25 88.5 25L88 25Q87 25 87 26L87 40Q87 55 79 72.5L79 72.5Q71 90 50 90L50 90Q29 90 21 72.5L21 72.5Q13 55 13 40L13 26Q13 25 12 25L11.5 25Q10 25 10 23Z" },
      eyes: { x: 50, y: 65, spacing: 17, scale: 1.05 },
    },
    defaultColor: "#ff4d5e",
    meaning: "Integrations, webhooks, connectors and plugins",
    keywords: ["integration", "integrations", "webhook", "webhooks", "connector", "connect", "plugin", "mcp", "slack", "linear", "zapier", "api"],
    category: "systems",
  },
  {
    spec: {
      version: 1,
      id: "anchor",
      name: "Anchor",
      body: { path: "M39 19A11 11 0 1 1 61 19A11 11 0 1 1 39 19ZM45.4 19A4.6 4.6 0 1 0 54.6 19A4.6 4.6 0 1 0 45.4 19ZM41 28Q41 26 43 26L57 26Q59 26 59 28L59 58Q59 60 57 60L43 60Q41 60 41 58ZM32.5 31L67.5 31A5.5 5.5 0 0 1 73 36.5L73 36.5A5.5 5.5 0 0 1 67.5 42L32.5 42A5.5 5.5 0 0 1 27 36.5L27 36.5A5.5 5.5 0 0 1 32.5 31ZM9.5 56.5C8.5 51.5 12 49.5 15.5 52.5L30 62.5C33 53 41 48.5 50 48.5C59 48.5 67 53 70 62.5L84.5 52.5C88 49.5 91.5 51.5 90.5 56.5C87 77 70 91.5 50 91.5C30 91.5 13 77 9.5 56.5Z" },
      eyes: { x: 50, y: 70, spacing: 15, scale: 1 },
    },
    defaultColor: "#4f86f7",
    meaning: "Stability, foundations, pinned and long-lived work",
    keywords: ["stability", "stable", "stabilize", "foundation", "foundations", "pinned", "harbor", "harden", "steady", "baseline"],
    category: "systems",
  },
  // Product: surfaces and audience
  {
    spec: {
      version: 1,
      id: "globe",
      name: "Globe",
      body: { path: "M19 42A27 27 0 1 1 73 42A27 27 0 1 1 19 42ZM65 9.1A38 38 0 0 1 33 77.7A3 3 0 0 1 35.1 72.1A32 32 0 0 0 62 14.3A3 3 0 0 1 65 9.1ZM53.8 18L60.8 10.4A3 3 0 0 1 65.2 14.4L58.2 22A3 3 0 0 1 53.8 18ZM40.8 65L36.8 76A3 3 0 0 1 31.2 74L35.2 63A3 3 0 0 1 40.8 65ZM41 76Q41 74 43 74L51 74Q53 74 53 76L53 84Q53 86 51 86L43 86Q41 86 41 84ZM31 81L63 81A5 5 0 0 1 68 86L68 86.5A5 5 0 0 1 63 91.5L31 91.5A5 5 0 0 1 26 86.5L26 86A5 5 0 0 1 31 81Z" },
      eyes: { x: 46, y: 41, spacing: 15, scale: 1.05 },
    },
    defaultColor: "#22b8f0",
    meaning: "Web, browsers, sites, internationalization and browser automation",
    keywords: ["web", "browser", "website", "webapp", "internet", "chrome", "chromium", "safari", "cua", "url", "domain", "i18n", "localization", "translation", "landing", "computer use"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "phone",
      name: "Phone",
      body: { path: "M24 20Q24 8 36 8L64 8Q76 8 76 16.5L76 23.5Q76 25 77.5 25L78 25Q80 25 80 27L80 41Q80 43 78 43L77.5 43Q76 43 76 44.5L76 80Q76 92 64 92L36 92Q24 92 24 80ZM43.5 15A2.6 2.6 0 0 0 43.5 20.2L56.5 20.2A2.6 2.6 0 0 0 56.5 15Z" },
      eyes: { x: 50, y: 46, spacing: 17, scale: 1.15 },
    },
    defaultColor: "#a78bfa",
    meaning: "iOS, Android, SwiftUI and mobile apps",
    keywords: ["ios", "iphone", "ipad", "mobile", "android", "swift", "swiftui", "expo", "xcode", "widget", "react native"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "monitor",
      name: "Monitor",
      body: { path: "M8 23Q8 14 17 14L83 14Q92 14 92 23L92 61Q92 70 83 70L62 70Q60 70 60 72L60 75Q60 78 63 78L67 78Q72 78 72 83L72 83Q72 88 67 88L33 88Q28 88 28 83L28 83Q28 78 33 78L37 78Q40 78 40 75L40 72Q40 70 38 70L17 70Q8 70 8 61Z" },
      eyes: { x: 50, y: 41, spacing: 19, scale: 1.25 },
    },
    defaultColor: "#5eead4",
    meaning: "Desktop apps, Electron, streaming and remote desktop",
    keywords: ["desktop", "electron", "macos", "mac", "windows", "linux", "screen", "stream", "streaming", "display", "vnc", "window", "remote desktop", "screen share"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "car",
      name: "Car",
      body: { path: "M20 77C12.5 77 8.5 73 8.5 66L8.5 54C8.5 47 12 43.5 17 42C20 27 28 19 43 19C58 19 65 27 71 43.5C85 45 91.5 50.5 91.5 60L91.5 66C91.5 73 87.5 77 80 77ZM15.5 76A11.5 11.5 0 1 1 38.5 76A11.5 11.5 0 1 1 15.5 76ZM61.5 76A11.5 11.5 0 1 1 84.5 76A11.5 11.5 0 1 1 61.5 76Z" },
      eyes: { x: 43, y: 49, spacing: 17, scale: 1.1 },
    },
    defaultColor: "#fb7185",
    meaning: "CarPlay, automotive, driving and transport",
    keywords: ["carplay", "automotive", "vehicle", "drive", "driving", "traffic", "transport", "delivery", "maps", "android auto"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "mic",
      name: "Mic",
      body: { path: "M50 8L50 8A23 23 0 0 1 73 31L73 43A23 23 0 0 1 50 66L50 66A23 23 0 0 1 27 43L27 31A23 23 0 0 1 50 8ZM86 42A36 36 0 0 1 14 42A3.5 3.5 0 0 1 21 42A29 29 0 0 0 79 42A3.5 3.5 0 0 1 86 42ZM47 74L53 74A2 2 0 0 1 55 76L55 84A2 2 0 0 1 53 86L47 86A2 2 0 0 1 45 84L45 76A2 2 0 0 1 47 74ZM35 82L65 82A5 5 0 0 1 70 87L70 87A5 5 0 0 1 65 92L35 92A5 5 0 0 1 30 87L30 87A5 5 0 0 1 35 82Z" },
      eyes: { x: 50, y: 36, spacing: 16, scale: 1.05 },
    },
    defaultColor: "#f472b6",
    meaning: "Voice, audio, speech and transcription",
    keywords: ["microphone", "voice", "audio", "speech", "transcription", "transcribe", "dictation", "podcast", "sound", "realtime", "tts", "stt", "whisper"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "bell",
      name: "Bell",
      body: { path: "M50 14C68 14 77 27 77 43C77 56 79.5 62 85 67.5C88.5 71.5 86.5 78 81 78L19 78C13.5 78 11.5 71.5 15 67.5C20.5 62 23 56 23 43C23 27 32 14 50 14ZM43.5 14.5A6.5 6.5 0 1 1 56.5 14.5A6.5 6.5 0 1 1 43.5 14.5ZM39 74L61 74A11 16 0 0 1 39 74Z" },
      eyes: { x: 50, y: 50, spacing: 17, scale: 1.1 },
    },
    defaultColor: "#fcc419",
    meaning: "Notifications, alerts, reminders and SMS",
    keywords: ["notification", "notifications", "notify", "alert", "alerts", "push", "reminder", "sms", "badge", "live activity"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "mailbox",
      name: "Mailbox",
      body: { path: "M31 16L57 16C70 16 79 26 79 39L79 60Q79 65 74 65L14 65Q9 65 9 60L9 39C9 26 18 16 31 16ZM36 61Q36 60 37 60L51 60Q52 60 52 61L52 87Q52 91 48 91L40 91Q36 91 36 87ZM79 46Q76 46 76 43L76 18Q76 14 80 14L88 14Q92 14 92 18L92 23Q92 27 88 27L85.5 27Q83.5 27 83.5 29L83.5 43Q83.5 46 80.5 46Z" },
      eyes: { x: 44, y: 41, spacing: 17, scale: 1.15 },
    },
    defaultColor: "#60a5fa",
    meaning: "Email, inbox, messages and newsletters",
    keywords: ["email", "mail", "inbox", "message", "messages", "messaging", "gmail", "imessage", "newsletter", "outreach", "envelope", "smtp"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "chat",
      name: "Chat",
      body: { path: "M28 14L72 14C82 14 90 22 90 32L90 54C90 64 82 72 72 72L42 72L25 86C23.5 87.3 21.5 86 22.3 84L27 71.5C17 70 10 63 10 54L10 32C10 22 18 14 28 14Z" },
      eyes: { x: 50, y: 42, spacing: 18, scale: 1.25 },
    },
    defaultColor: "#4ade80",
    meaning: "Chat, conversations, messaging, support, community and feedback",
    // No "review" words: "Security review" and "Perf review" are about their subject.
    keywords: ["conversation", "messenger", "support", "feedback", "discussion", "chatbot", "community", "discord"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "chart",
      name: "Chart",
      body: { path: "M9 58Q9 52 15 52L27 52Q33 52 33 58L33 70Q33 72 35 72L36 72Q38 72 38 70L38 37Q38 31 44 31L55 31Q61 31 61 37L61 47Q61 49 63 49L64 49Q66 49 66 47L66 16Q66 10 72 10L85 10Q91 10 91 16L91 83Q91 90 84 90L16 90Q9 90 9 83Z" },
      eyes: { x: 60, y: 68, spacing: 17, scale: 1.05 },
    },
    defaultColor: "#34d3c0",
    meaning: "Analytics, metrics, PostHog, growth numbers and reporting",
    keywords: ["analytics", "metrics", "metric", "posthog", "dashboard", "report", "reporting", "stats", "kpi", "funnel", "graph", "usage", "retention", "insights"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "palette",
      name: "Palette",
      body: { path: "M49 14C73 13 91 27 91.5 46C92 60 82 65 72 63.5C64 62.5 59.5 67 62 74C64.5 81.5 59 87 49 87C25 87 8.5 70 8.5 50C8.5 30 25 15 49 14ZM69.5 45A5.5 5.5 0 1 0 80.5 45A5.5 5.5 0 1 0 69.5 45ZM21.4 67A4.6 4.6 0 1 0 30.6 67A4.6 4.6 0 1 0 21.4 67ZM38.4 75.5A4.6 4.6 0 1 0 47.6 75.5A4.6 4.6 0 1 0 38.4 75.5Z" },
      eyes: { x: 46, y: 42, spacing: 17, scale: 1.1 },
    },
    defaultColor: "#c084fc",
    meaning: "UI, design, themes and visual polish",
    keywords: ["ui", "design", "theme", "color", "colors", "css", "style", "styling", "polish", "figma", "visual", "frontend", "animation", "branding", "art", "icon"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "book",
      name: "Book",
      body: { path: "M50 22C41 14.5 27 12.5 13 14.5Q8.5 15.2 8.5 19.5L8.5 75Q8.5 79.5 13 79C27 77.5 40 79.5 46.5 86Q50 89.5 53.5 86C60 79.5 73 77.5 87 79Q91.5 79.5 91.5 75L91.5 19.5Q91.5 15.2 87 14.5C73 12.5 59 14.5 50 22Z" },
      eyes: { x: 50, y: 49, spacing: 22, scale: 1.15 },
    },
    defaultColor: "#f59e6b",
    meaning: "Documentation, guides, writing and knowledge",
    keywords: ["docs", "doc", "documentation", "guide", "readme", "wiki", "tutorial", "knowledge", "notes", "writing", "blog", "changelog", "learn"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "megaphone",
      name: "Megaphone",
      body: { path: "M8 44Q8 36 15.9 34.6L22.1 33.4Q30 32 37.3 28.7L73.3 12.2Q76 11 76 14L76 80Q76 83 73.3 81.8L37.3 65.3Q30 62 22.1 60.6L15.9 59.4Q8 58 8 50ZM78 8L78 8A6 6 0 0 1 84 14L84 80A6 6 0 0 1 78 86L78 86A6 6 0 0 1 72 80L72 14A6 6 0 0 1 78 8ZM24.4 58Q24 56 26 56.4L40 59.6Q42 60 42.3 62L45.1 79.1Q46 85 40.1 85.8L36.9 86.2Q31 87 29.7 81.1ZM84.1 35.7A12 12 0 0 1 84.1 58.3A3.3 3.3 0 0 1 81.9 52.2A5.5 5.5 0 0 0 81.9 41.8A3.3 3.3 0 0 1 84.1 35.7Z" },
      eyes: { x: 56, y: 47, spacing: 15, scale: 1 },
    },
    defaultColor: "#ff8a3d",
    meaning: "Marketing, announcements, campaigns and growth",
    keywords: ["marketing", "growth", "announcement", "announce", "campaign", "promo", "social", "ads", "seo", "sales", "tweet", "launchday", "producthunt", "product hunt"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "camera",
      name: "Camera",
      body: { path: "M8 37Q8 28 17 28L25 28Q29 28 30.9 24.5L33.2 20.3Q36 15 42 15L58 15Q64 15 66.8 20.3L69.1 24.5Q71 28 72.5 28L73 28Q74 28 74 27L74 25Q74 22 77 22L83 22Q86 22 86 25L86 27Q86 28 86.9 28.4L89 29.5Q92 31 92 37L92 75Q92 86 81 86L19 86Q8 86 8 75Z" },
      eyes: { x: 50, y: 55, spacing: 19, scale: 1.25 },
    },
    defaultColor: "#f87196",
    meaning: "Screenshots, video, photos, recording and visual proof",
    keywords: ["screenshot", "screenshots", "video", "photo", "photos", "image", "images", "recording", "record", "proof", "demo", "capture", "media", "gallery"],
    category: "product",
  },
  {
    spec: {
      version: 1,
      id: "controller",
      name: "Controller",
      body: { path: "M28 22C38 20 44 23 50 23C56 23 62 20 72 22C84 24 90 34 91 48C92 62 91 76 82 80C75 83 69 78 66 72C63 67 58 66 50 66C42 66 37 67 34 72C31 78 25 83 18 80C9 76 8 62 9 48C10 34 16 24 28 22Z" },
      eyes: { x: 50, y: 42, spacing: 16, scale: 1.05 },
    },
    defaultColor: "#7c6cf5",
    meaning: "Games, play and interactive experiences",
    keywords: ["game", "games", "gaming", "gamepad", "play", "unity", "godot", "player", "arcade"],
    category: "product",
  },
  // Vibe: how the work feels
  {
    spec: {
      version: 1,
      id: "compass",
      name: "Compass",
      body: { path: "M20.5 50A29.5 29.5 0 1 1 79.5 50A29.5 29.5 0 1 1 20.5 50ZM50 36Q50 40 53 37.3L58.8 32Q61 30 58 30L42 30Q39 30 40.3 27.3L48.2 11.6Q50 8 50 12ZM72.7 59.7Q70 61 68 58.8L62.7 53Q60 50 62.7 47L68 41.2Q70 39 72.7 40.3L88.4 48.2Q92 50 88.4 51.8ZM40.3 72.7Q39 70 41.2 68L47 62.7Q50 60 53 62.7L58.8 68Q61 70 59.7 72.7L51.8 88.4Q50 92 48.2 88.4ZM27.3 40.3Q30 39 32 41.2L37.3 47Q40 50 37.3 53L32 58.8Q30 61 27.3 59.7L11.6 51.8Q8 50 11.6 48.2Z" },
      eyes: { x: 50, y: 49, spacing: 16, scale: 1.1 },
    },
    defaultColor: "#ef7f5a",
    meaning: "Exploration, research, discovery and planning",
    keywords: ["explore", "exploration", "research", "discovery", "discover", "plan", "planning", "strategy", "roadmap", "navigate", "navigation", "investigate", "spec", "direction"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "lightbulb",
      name: "Lightbulb",
      body: { path: "M36 72L36 66C36 60 18 55 18 40A32 32 0 0 1 82 40C82 55 64 60 64 66L64 72ZM36 68L64 68L64 77A4 4 0 0 1 60 81L40 81A4 4 0 0 1 36 77ZM43 78L57 78L57 84A4 4 0 0 1 53 88L47 88A4 4 0 0 1 43 84Z" },
      eyes: { x: 50, y: 40, spacing: 17, scale: 1.2 },
    },
    defaultColor: "#ffd43b",
    meaning: "Ideas, brainstorming, prototypes and new concepts",
    keywords: ["idea", "ideas", "brainstorm", "prototype", "concept", "invent", "innovation", "inspiration", "poc", "proof of concept"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "spark",
      name: "Spark",
      body: { path: "M46.5 13.5C47.5 8.8 52.5 8.8 53.5 13.5C57 28 71 42.5 86.5 46.3C91.3 47.5 91.3 52.5 86.5 53.7C71 57.5 57 72 53.5 86.5C52.5 91.2 47.5 91.2 46.5 86.5C43 72 29 57.5 13.5 53.7C8.7 52.5 8.7 47.5 13.5 46.3C29 42.5 43 28 46.5 13.5Z" },
      eyes: { x: 50, y: 50, spacing: 14, scale: 1 },
    },
    defaultColor: "#b18cff",
    meaning: "AI, models, prompts and agent magic",
    keywords: ["ai", "ml", "llm", "model", "models", "prompt", "prompts", "gpt", "claude", "gemini", "codex", "openai", "anthropic", "inference", "magic", "star", "sparkle"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "crown",
      name: "Crown",
      body: { path: "M24 86Q17 86 16 79.1L9.7 37.9Q9 33 13.3 35.6L27.7 44.4Q32 47 34.6 42.7L46.9 22.1Q50 17 53.1 22.1L65.4 42.7Q68 47 72.3 44.4L86.7 35.6Q91 33 90.3 37.9L84 79.1Q83 86 76 86ZM8.2 30A6.3 6.3 0 1 1 20.8 30A6.3 6.3 0 1 1 8.2 30ZM42.5 16A7.5 7.5 0 1 1 57.5 16A7.5 7.5 0 1 1 42.5 16ZM79.2 30A6.3 6.3 0 1 1 91.8 30A6.3 6.3 0 1 1 79.2 30Z" },
      eyes: { x: 50, y: 65, spacing: 17, scale: 1.1 },
    },
    defaultColor: "#a66cff",
    meaning: "Leading, coordinating and top-priority work",
    keywords: ["king", "queen", "boss", "chief", "captain", "coordinator", "coordinate", "orchestrate", "orchestrator", "manage", "manager", "vip", "premium"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "trophy",
      name: "Trophy",
      body: { path: "M25.3 15Q25 10 30 10L70 10Q75 10 74.7 15L73.9 28Q73 44 65.5 54L62.8 57.6Q58 64 50 64L50 64Q42 64 37.2 57.6L34.5 54Q27 44 26.1 28ZM30 18L20 18C12 18 9 23 9 30C9 42 18 50 32 50ZM28 25L28 42.5C20.5 41.5 16 37 16 30.5C16 26.5 17.5 25 20.5 25ZM70 18L70 50C82 50 91 42 91 30C91 23 88 18 80 18ZM72 25L79.5 25C82.5 25 84 26.5 84 30.5C84 37 79.5 41.5 72 42.5ZM42.8 60Q43 58 45 58L55 58Q57 58 57.2 60L59.8 80Q60 82 58 82L42 82Q40 82 40.2 80ZM32 77L68 77A5 5 0 0 1 73 82L73 86A5 5 0 0 1 68 91L32 91A5 5 0 0 1 27 86L27 82A5 5 0 0 1 32 77Z" },
      eyes: { x: 50, y: 33, spacing: 15, scale: 1 },
    },
    defaultColor: "#f7b52c",
    meaning: "Milestones, goals, wins and competitions",
    keywords: ["milestone", "goal", "goals", "win", "winning", "achievement", "okr", "award", "competition", "hackathon", "leaderboard", "benchmark", "finish"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "barbell",
      name: "Barbell",
      body: { path: "M12 41L12 41A4 4 0 0 1 16 45L16 55A4 4 0 0 1 12 59L12 59A4 4 0 0 1 8 55L8 45A4 4 0 0 1 12 41ZM18 29L18 29A4 4 0 0 1 22 33L22 67A4 4 0 0 1 18 71L18 71A4 4 0 0 1 14 67L14 33A4 4 0 0 1 18 29ZM26 17L26 17A5 5 0 0 1 31 22L31 78A5 5 0 0 1 26 83L26 83A5 5 0 0 1 21 78L21 22A5 5 0 0 1 26 17ZM38 33L62 33A10 10 0 0 1 72 43L72 57A10 10 0 0 1 62 67L38 67A10 10 0 0 1 28 57L28 43A10 10 0 0 1 38 33ZM74 17L74 17A5 5 0 0 1 79 22L79 78A5 5 0 0 1 74 83L74 83A5 5 0 0 1 69 78L69 22A5 5 0 0 1 74 17ZM82 29L82 29A4 4 0 0 1 86 33L86 67A4 4 0 0 1 82 71L82 71A4 4 0 0 1 78 67L78 33A4 4 0 0 1 82 29ZM88 41L88 41A4 4 0 0 1 92 45L92 55A4 4 0 0 1 88 59L88 59A4 4 0 0 1 84 55L84 45A4 4 0 0 1 88 41Z" },
      eyes: { x: 50, y: 50, spacing: 15, scale: 1.05 },
    },
    defaultColor: "#f43f5e",
    meaning: "Heavy lifting, scale, load, fitness and training",
    keywords: ["gym", "fitness", "workout", "training", "strength", "heavy", "load", "stress", "scale", "scaling", "exercise", "heavy lifting"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "heart",
      name: "Heart",
      body: { path: "M50 26C55.5 16 64 12 72 12C83.5 12 91.5 21.5 91.5 34C91.5 58 70 76 53.5 87.2Q50 89.6 46.5 87.2C30 76 8.5 58 8.5 34C8.5 21.5 16.5 12 28 12C36 12 44.5 16 50 26Z" },
      eyes: { x: 50, y: 47, spacing: 18, scale: 1.2 },
    },
    defaultColor: "#ff6b8b",
    meaning: "Health, user care, UX and wellbeing",
    keywords: ["health", "healthcare", "ux", "care", "wellbeing", "wellness", "accessibility", "a11y", "love", "onboarding", "delight", "donation", "dating"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "sprout",
      name: "Sprout",
      body: { path: "M49.5 19L50.5 19A3 3 0 0 1 53.5 22L53.5 46L46.5 46L46.5 22A3 3 0 0 1 49.5 19ZM49 38C36 41 22.5 36 17.6 23.4A1.4 1.4 0 0 1 18.4 21.6C29 17.5 41.5 21.5 49 34ZM51 30C57 14.5 72 8.5 82.6 11.8A1.4 1.4 0 0 1 83.5 13.4C80.5 27.5 66 35.5 51 34ZM24 44L76 44A4 4 0 0 1 80 48L80 54A4 4 0 0 1 76 58L24 58A4 4 0 0 1 20 54L20 48A4 4 0 0 1 24 44ZM24 56L76 56L71 84C70.4 87.5 68 90 64.5 90L35.5 90C32 90 29.6 87.5 29 84Z" },
      eyes: { x: 50, y: 71, spacing: 16, scale: 1.05 },
    },
    defaultColor: "#65c94a",
    meaning: "New projects, early growth, learning and sustainability",
    keywords: ["seed", "plant", "greenfield", "bootstrap", "starter", "scaffold", "setup", "garden", "sustainability", "climate", "new project"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "watering-can",
      name: "Watering Can",
      body: { path: "M32 38L62 38C68 38 71 41 72 47L74 76C74.5 82 70 86 64 86L30 86C24 86 19.5 82 20 76L22 47C23 41 26 38 32 38ZM23 63C14 63 8.5 57 8.5 48C8.5 37 13 30.5 19 30.5C25 30.5 28.5 34 30 39.5L26 52ZM23.5 42C22 38 20 36 17.5 36C15 36 14 41 14 48C14 54 16 57.5 22 58L23.5 47ZM69 66C75 61 78 55 80 46.5L88 49.5C85 62 80 73 72 81ZM78.7 43A7 4.5 25 0 1 91.3 49A7 4.5 25 0 1 78.7 43Z" },
      eyes: { x: 47, y: 61, spacing: 16, scale: 1.15 },
    },
    defaultColor: "#4fb8d8",
    meaning: "Nurturing, upkeep, retention and steady improvement",
    keywords: ["nurture", "upkeep", "water", "gardening", "improve", "improvement", "iterate", "iteration", "backlog", "groom", "tend"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "mug",
      name: "Mug",
      body: { path: "M22 20L62 20C67 20 70 23 70 28L70 72C70 80 64 86 56 86L28 86C20 86 14 80 14 72L14 28C14 23 17 20 22 20ZM68 36C80 34 87 42 87 53C87 64 80 72 68 70ZM69 45L69 61C75.5 62 79 58.5 79 53C79 47.5 76 44 69 45Z" },
      eyes: { x: 42, y: 49, spacing: 16, scale: 1.15 },
    },
    defaultColor: "#c08457",
    meaning: "Everyday tasks, routines, breaks and small fixes",
    keywords: ["coffee", "tea", "cafe", "morning", "daily", "routine", "standup", "everyday", "misc", "chores"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "ghost",
      name: "Ghost",
      body: { path: "M50 9C70 9 82 24 82 44C86 46 90.5 50 91.3 55C92 60 87.5 62.5 82 60.5L82 84C82 89.5 77 91 73.5 87.5C69 83 65.5 83 61.5 87.5C57.5 92 53.5 91.5 50 87.5C46.5 83.5 42.5 83 38.5 87.5C34.5 92 30.5 91 27 87.5C23 83.5 18 88 18 82L18 60.5C12.5 62.5 8 60 8.7 55C9.5 50 14 46 18 44C18 24 30 9 50 9Z" },
      eyes: { x: 50, y: 42, spacing: 18, scale: 1.25 },
    },
    defaultColor: "#d8d4f7",
    meaning: "Stealth, background jobs and hidden or headless work",
    keywords: ["stealth", "background", "daemon", "hidden", "headless", "invisible", "cron", "silent", "spooky", "incognito"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "clover",
      name: "Clover",
      body: { path: "M50 9C62.5 9 70 18 67.5 30C80 27.5 91 35 91 48C91 61 80 68.5 67.5 66C65 65.5 62 64 60 62C59 72 61 80 65 86C67 89.5 64.5 91.5 61 91.3C50 90.5 43 78 42 61C39.5 63.7 36 65.5 32.5 66C20 68.5 9 61 9 48C9 35 20 27.5 32.5 30C30 18 37.5 9 50 9Z" },
      eyes: { x: 50, y: 45, spacing: 16, scale: 1.1 },
    },
    defaultColor: "#3fbf6b",
    meaning: "Luck, side bets and playful side projects",
    keywords: ["luck", "lucky", "irish", "side", "bet", "hobby", "side project"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "droplet",
      name: "Droplet",
      body: { path: "M46.5 11Q50 6.5 53.5 11C62 24 82 42 82 61C82 78.5 68 91 50 91C32 91 18 78.5 18 61C18 42 38 24 46.5 11Z" },
      eyes: { x: 50, y: 61, spacing: 17, scale: 1.15 },
    },
    defaultColor: "#38bdf8",
    meaning: "Calm flow, liquid, streams of data and clean-up",
    keywords: ["water", "liquid", "flow", "leak", "rain", "hydration", "ocean", "fluid"],
    category: "vibe",
  },
  {
    spec: {
      version: 1,
      id: "pebble",
      name: "Pebble",
      body: { path: "M44 19C66 15 88 27 91 49C93.5 69 78 82 54 83C28 84 9 74 8.5 55C8 36 23 22.5 44 19Z" },
      eyes: { x: 50, y: 49, spacing: 18, scale: 1.2 },
    },
    defaultColor: "#a8a29e",
    meaning: "Small, simple, quiet or general work",
    keywords: ["stone", "rock", "minimal", "tiny", "calm", "zen"],
    category: "vibe",
  },
];

/** Catalog geometry only: gallery picks and safe fallbacks when generation fails. */
export const LEAD_AVATAR_PRESETS: readonly LeadAvatarSpec[] = LEAD_AVATAR_CATALOG.map((item) => item.spec);

const LEAD_AVATAR_CATALOG_BY_ID: ReadonlyMap<string, LeadAvatarCatalogItem> = new Map(
  LEAD_AVATAR_CATALOG.map((item) => [item.spec.id, item]),
);

/** Cute smooth blob shown in the empty Lead pill before the person types. */
export const DEFAULT_LEAD_DRAFT_AVATAR: LeadAvatarConfig = {
  definition: LEAD_AVATAR_CATALOG_BY_ID.get("pebble")!.spec,
  color: "#8b5cf6",
  material: "flat",
};

export function lookupLeadCatalogItem(id: string): LeadAvatarCatalogItem | null {
  return LEAD_AVATAR_CATALOG_BY_ID.get(id) ?? null;
}

/** Answer keys for a Jev choice question: catalog id → what it stands for. */
export function buildLeadAvatarJevCriteria(): Record<string, string> {
  return Object.fromEntries(LEAD_AVATAR_CATALOG.map((item) => [item.spec.id, item.meaning]));
}

const LEAD_MATCH_MAX_CHARS = 600;
/** A word the user is still typing counts once this much of the keyword is there. */
const LEAD_MATCH_MIN_PREFIX_CHARS = 4;
const LEAD_MATCH_MIN_PREFIX_SHARE = 0.6;
/** Longest ending ("s", "ed", "ing") a word may add to a keyword. */
const LEAD_MATCH_MAX_SUFFIX_CHARS = 3;

/** A whole phrase ("remote desktop") outweighs any one of its words. */
const LEAD_MATCH_PHRASE_SCORE = 4;

function leadMatchTokens(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** 3 for the word itself, 2 for an inflection, 1 for a word still being typed, 0 for no match. */
function leadTokenMatch(token: string, term: string): number {
  if (token === term) return 3;
  if (term.length >= LEAD_MATCH_MIN_PREFIX_CHARS && token.startsWith(term)) {
    return token.length - term.length <= LEAD_MATCH_MAX_SUFFIX_CHARS ? 2 : 0;
  }
  if (token.length >= LEAD_MATCH_MIN_PREFIX_CHARS && term.startsWith(token)) {
    return token.length / term.length >= LEAD_MATCH_MIN_PREFIX_SHARE ? 1 : 0;
  }
  return 0;
}

const LEAD_MATCH_TERMS = LEAD_AVATAR_CATALOG.map((item) => ({
  item,
  terms: [item.spec.name, ...item.keywords].map(leadMatchTokens),
}));

/**
 * The catalog character that fits what the user is typing, with no model call.
 * Null when nothing matches, so the caller keeps the avatar it already shows.
 * Ties go to the character named first in the text, then to catalog order.
 */
export function matchLeadPresetLocally(text: string): LeadAvatarCatalogItem | null {
  const allTokens = leadMatchTokens(text.slice(0, LEAD_MATCH_MAX_CHARS));
  if (allTokens.length === 0) return null;
  const tokens = [...new Set(allTokens)];
  const phraseText = ` ${allTokens.join(" ")} `;
  let best: { item: LeadAvatarCatalogItem; score: number; at: number } | null = null;
  for (const { item, terms } of LEAD_MATCH_TERMS) {
    let score = 0;
    let at = Number.POSITIVE_INFINITY;
    // Each word counts once per character, for its strongest term.
    tokens.forEach((token, index) => {
      let strongest = 0;
      for (const words of terms) {
        if (words.length === 1) strongest = Math.max(strongest, leadTokenMatch(token, words[0]!));
      }
      if (strongest > 0) {
        score += strongest;
        at = Math.min(at, index);
      }
    });
    for (const words of terms) {
      if (words.length < 2 || !phraseText.includes(` ${words.join(" ")} `)) continue;
      score += LEAD_MATCH_PHRASE_SCORE;
      at = Math.min(at, tokens.indexOf(words[0]!));
    }
    if (score > 0 && (!best || score > best.score || (score === best.score && at < best.at))) {
      best = { item, score, at };
    }
  }
  return best?.item ?? null;
}

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const AVATAR_ID_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const SAFE_SVG_PATH_RE = /^[MLHVCSQTAZmlhvcsqtaz0-9.,+\-\s]+$/;
const SVG_PATH_COMMAND_RE = /[MLHVCSQTAZmlhvcsqtaz]/g;

export type LeadAvatarValidationResult =
  | { ok: true; value: LeadAvatarSpec }
  | { ok: false; errors: string[] };

/**
 * Pure-TS validator matching the `open-bot-avatar` v1 contract.
 * Keeps invalid or unsafe paths out of persisted session metadata across main,
 * renderer, web client, CLI, and iOS.
 */
export function validateLeadAvatarSpec(raw: unknown): LeadAvatarValidationResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["Avatar definition must be an object."] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    errors.push("version must be 1.");
  }
  const idRaw = typeof obj.id === "string" ? obj.id.trim().toLowerCase() : "";
  const normalizedId = idRaw.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  if (!normalizedId || !AVATAR_ID_SLUG_RE.test(normalizedId)) {
    errors.push("id must be a 1-40 character lowercase slug.");
  }
  const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 40) : "";
  if (!name) {
    errors.push("name must be a non-empty string.");
  }

  const body = obj.body && typeof obj.body === "object" && !Array.isArray(obj.body)
    ? (obj.body as Record<string, unknown>)
    : null;
  const path = typeof body?.path === "string" ? body.path.trim() : "";
  if (!path) {
    errors.push("body.path is required.");
  } else {
    if (path.length > 6000) errors.push("body.path exceeds 6000 characters.");
    if (!SAFE_SVG_PATH_RE.test(path)) errors.push("body.path contains unsupported characters.");
    if (!/^[Mm]/.test(path)) errors.push("body.path must start with M/m.");
    const commands = path.match(SVG_PATH_COMMAND_RE) ?? [];
    if (commands.length < 2) errors.push("body.path must contain at least 2 commands.");
    if (commands.length > 400) errors.push("body.path exceeds 400 commands.");
  }

  const eyes = obj.eyes && typeof obj.eyes === "object" && !Array.isArray(obj.eyes)
    ? (obj.eyes as Record<string, unknown>)
    : null;
  const x = typeof eyes?.x === "number" && Number.isFinite(eyes.x) ? eyes.x : NaN;
  const y = typeof eyes?.y === "number" && Number.isFinite(eyes.y) ? eyes.y : NaN;
  const spacing = typeof eyes?.spacing === "number" && Number.isFinite(eyes.spacing) ? eyes.spacing : NaN;
  const scale = typeof eyes?.scale === "number" && Number.isFinite(eyes.scale) ? eyes.scale : NaN;

  if (!Number.isFinite(x) || x < 6 || x > 94) errors.push("eyes.x must be in 6..94.");
  if (!Number.isFinite(y) || y < 6 || y > 94) errors.push("eyes.y must be in 6..94.");
  if (!Number.isFinite(scale) || scale < 0.6 || scale > 1.8) errors.push("eyes.scale must be in 0.6..1.8.");
  if (!Number.isFinite(spacing) || spacing < 7 * (Number.isFinite(scale) ? scale : 1) || spacing > 60) {
    errors.push("eyes.spacing must be >= 7 * scale and <= 60.");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      version: 1,
      id: normalizedId,
      name,
      body: { path },
      eyes: {
        x: Math.round(x * 100) / 100,
        y: Math.round(y * 100) / 100,
        spacing: Math.round(spacing * 100) / 100,
        scale: Math.round(scale * 100) / 100,
      },
    },
  };
}

export function normalizeLeadHexColor(value: unknown, fallback = DEFAULT_LEAD_AVATAR_COLOR): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return SAFE_HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : fallback;
}

export function normalizeLeadAvatarMaterial(value: unknown): LeadAvatarMaterial {
  return LEAD_AVATAR_MATERIALS.find((material) => material === value) ?? DEFAULT_LEAD_AVATAR_MATERIAL;
}

export function normalizeLeadChildReportMode(value: unknown): LeadChildReportMode {
  return value === "immediate" ? "immediate" : "on_milestone";
}

function stableSeedHash(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Neutral characters a Lead may get by chance, in the order iOS hashes over
 * (`leadAvatarPresets` in `RemoteModels.swift`). Catalog growth must not change
 * the avatar of a Lead saved without geometry, so this list is pinned.
 */
const LEAD_AVATAR_FALLBACK_IDS = ["cloud", "pebble", "clover", "shield", "droplet", "rocket", "sprout", "spark"] as const;

/** Deterministic fallback preset for a Lead id or title. */
export function fallbackLeadAvatarPreset(seed = "lead"): LeadAvatarSpec {
  const index = stableSeedHash(seed || "lead") % LEAD_AVATAR_FALLBACK_IDS.length;
  return LEAD_AVATAR_CATALOG_BY_ID.get(LEAD_AVATAR_FALLBACK_IDS[index]!)!.spec;
}

/** Deterministic palette entry for a Lead id or title. */
export function defaultLeadColorPreset(seed = "lead"): LeadColorPreset {
  const index = stableSeedHash(`color:${seed || "lead"}`) % LEAD_AVATAR_COLOR_PALETTE.length;
  return LEAD_AVATAR_COLOR_PALETTE[index]!;
}

/** Build a fresh default Lead configuration for promotion or new Lead launch. */
export function createDefaultLeadConfig(options?: {
  seed?: string;
  promotedAt?: string;
  generating?: boolean;
  color?: string;
  material?: LeadAvatarMaterial;
  definition?: LeadAvatarSpec | null;
  prompt?: string | null;
  quietBackgroundWakes?: boolean;
  childReportMode?: LeadChildReportMode;
}): SessionLeadConfig {
  const seed = options?.seed?.trim() || "lead";
  const colorPreset = defaultLeadColorPreset(seed);
  const definition = options?.definition !== undefined
    ? options.definition
    : fallbackLeadAvatarPreset(seed);
  const color = normalizeLeadHexColor(options?.color, colorPreset.hex);
  return {
    v: SESSION_LEAD_SCHEMA_VERSION,
    promotedAt: options?.promotedAt ?? new Date().toISOString(),
    avatar: {
      definition,
      color,
      ...(colorPreset.eyeColor ? { eyeColor: colorPreset.eyeColor } : {}),
      material: normalizeLeadAvatarMaterial(options?.material),
      ...(options?.prompt ? { prompt: options.prompt.trim().slice(0, 200) } : {}),
      ...(options?.generating ? { generating: true } : {}),
    },
    quietBackgroundWakes: options?.quietBackgroundWakes ?? true,
    childReportMode: normalizeLeadChildReportMode(options?.childReportMode),
  };
}

/** Normalize a raw Lead config object (lenient on optional fields; returns null if unusable). */
export function normalizeSessionLeadConfig(raw: unknown): SessionLeadConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== undefined && obj.v !== 1) return null;

  const promotedAt = typeof obj.promotedAt === "string" && obj.promotedAt.trim().length > 0
    ? obj.promotedAt.trim()
    : new Date().toISOString();

  const rawAvatar = obj.avatar && typeof obj.avatar === "object" && !Array.isArray(obj.avatar)
    ? (obj.avatar as Record<string, unknown>)
    : {};

  let definition: LeadAvatarSpec | null = null;
  if (rawAvatar.definition != null) {
    const validated = validateLeadAvatarSpec(rawAvatar.definition);
    if (validated.ok) definition = validated.value;
  }

  const color = normalizeLeadHexColor(rawAvatar.color, DEFAULT_LEAD_AVATAR_COLOR);
  const eyeColor = typeof rawAvatar.eyeColor === "string" && SAFE_HEX_COLOR_RE.test(rawAvatar.eyeColor.trim())
    ? rawAvatar.eyeColor.trim().toLowerCase()
    : null;
  const material = normalizeLeadAvatarMaterial(rawAvatar.material);
  const prompt = typeof rawAvatar.prompt === "string" && rawAvatar.prompt.trim().length > 0
    ? rawAvatar.prompt.trim().slice(0, 200)
    : null;
  const generating = rawAvatar.generating === true;
  const autoUpgradedAt = typeof rawAvatar.autoUpgradedAt === "string" && Number.isFinite(Date.parse(rawAvatar.autoUpgradedAt))
    ? rawAvatar.autoUpgradedAt.trim()
    : null;

  return {
    v: SESSION_LEAD_SCHEMA_VERSION,
    promotedAt,
    avatar: {
      definition,
      color,
      ...(eyeColor ? { eyeColor } : {}),
      material,
      ...(prompt ? { prompt } : {}),
      ...(generating ? { generating: true } : {}),
      ...(autoUpgradedAt ? { autoUpgradedAt } : {}),
      ...(rawAvatar.manuallyCustomized === true ? { manuallyCustomized: true } : {}),
    },
    quietBackgroundWakes: obj.quietBackgroundWakes !== false,
    childReportMode: normalizeLeadChildReportMode(obj.childReportMode),
  };
}

export function parseSessionLeadConfigJson(raw: string | null | undefined): SessionLeadConfig | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return normalizeSessionLeadConfig(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

export function serializeSessionLeadConfig(lead: SessionLeadConfig | null | undefined): string | null {
  if (!lead) return null;
  const normalized = normalizeSessionLeadConfig(lead);
  return normalized ? JSON.stringify(normalized) : null;
}

export function isLeadSession(session: { lead?: SessionLeadConfig | null } | null | undefined): boolean {
  return Boolean(session?.lead);
}

/**
 * Resolve the effective `LeadAvatarSpec` to draw for a Lead (falls back
 * deterministically to a built-in preset when `definition` is absent).
 */
export function resolveLeadAvatarSpec(
  lead: SessionLeadConfig | null | undefined,
  seed?: string,
): LeadAvatarSpec {
  return lead?.avatar?.definition ?? fallbackLeadAvatarPreset(seed || lead?.promotedAt || "lead");
}

/** Every JSON value an LLM response may hold: the whole text, then its outermost `{…}` (fences and prose dropped). */
function parseModelJsonCandidates(text: string): unknown[] {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const firstBrace = stripped.indexOf("{");
  const lastBrace = stripped.lastIndexOf("}");
  const candidates = new Set([stripped]);
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.add(stripped.slice(firstBrace, lastBrace + 1));
  const parsed: unknown[] = [];
  for (const candidate of candidates) {
    try {
      parsed.push(JSON.parse(candidate));
    } catch {
      // try next candidate
    }
  }
  return parsed;
}

/**
 * The `open-bot-avatar` v1 spec in an LLM response (raw JSON, fenced or in
 * prose). Extra keys such as a top-level `color` are dropped from the spec.
 */
export function extractLeadAvatarSpecFromModelText(text: string): LeadAvatarValidationResult {
  if (!text.trim()) return { ok: false, errors: ["Empty avatar model response."] };
  for (const parsed of parseModelJsonCandidates(text)) {
    const checked = validateLeadAvatarSpec(parsed);
    if (checked.ok) return checked;
  }
  return { ok: false, errors: ["Could not parse a valid open-bot-avatar v1 JSON definition."] };
}

/** The optional top-level `"color":"#hex"` beside the spec, or null when absent or not a hex color. */
export function extractLeadAvatarColorFromModelText(text: string): string | null {
  for (const parsed of parseModelJsonCandidates(text)) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const color = normalizeLeadHexColor((parsed as Record<string, unknown>).color, "");
    if (color) return color;
  }
  return null;
}

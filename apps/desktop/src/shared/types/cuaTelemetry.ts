import { JEV_KEY_SKIP_REASONS } from "./jev";

/**
 * The closed words of computer-use telemetry (`cuaProductAnalytics.ts`). The
 * analytics policy allows exactly these, so a new value is added here or it is
 * dropped. `cua_surface` is the screen driven; `surface` on every event is the
 * DAEX client and means something else.
 */
export const CUA_SURFACES = [
  "mac_desktop", "windows_desktop", "linux_desktop", "cloud_linux", "cloud_mac", "scout_screen",
  "browser", "app_control", "ios_sim", "cloud_iphone", "android", "own_screen",
] as const;
export type CuaSurface = (typeof CUA_SURFACES)[number];

/** What read or drove the screen. */
export const CUA_BACKENDS = [
  "ax", "uia", "atspi", "cdp", "sim_helper", "uiautomator", "android_cli", "cloud_phone", "ocr", "screenshot",
] as const;
export type CuaBackend = (typeof CUA_BACKENDS)[number];

export const CUA_ACTION_KINDS = [
  "click", "long_press", "type", "press", "fill", "clear", "scroll", "drag", "swipe", "hover", "select", "upload",
  "paste", "wait", "navigate", "open", "rotate", "batch", "other",
] as const;
export type CuaActionKind = (typeof CUA_ACTION_KINDS)[number];

/** `ComputerUseActionEffect.status`. */
export const CUA_EFFECT_STATUSES = ["observed", "unconfirmed", "not_checked", "waiting_for_approval"] as const;
export type CuaEffectStatus = (typeof CUA_EFFECT_STATUSES)[number];

/** Who decided the action, cheapest first. */
export const CUA_EXECUTION_TIERS = ["local", "replay", "jev_text", "jev_ocr", "jev_vision", "cheap_model", "main_model"] as const;
export type CuaExecutionTier = (typeof CUA_EXECUTION_TIERS)[number];

export const CUA_CONFIDENCE_BUCKETS = ["under_50", "50_80", "80_95", "over_95"] as const;
export const CUA_DIFF_MODES = ["full", "diff"] as const;

export const CUA_REPLAY_OUTCOMES = ["hit", "miss", "healed", "pruned"] as const;
export type CuaReplayOutcome = (typeof CUA_REPLAY_OUTCOMES)[number];

export const CUA_JEV_ROUTES = ["opencode_free", "daex_bonus", "fallback_cheap_model", "fallback_rules"] as const;
export type CuaJevRoute = (typeof CUA_JEV_ROUTES)[number];
export const CUA_JEV_MODES = ["text", "vision"] as const;
export type CuaJevMode = (typeof CUA_JEV_MODES)[number];
/** Why a free or bonus Jev route did not take the question. */
export const CUA_JEV_CAP_REASONS = [...JEV_KEY_SKIP_REASONS, "free_spent", "account_cap", "global_cap"] as const;
export type CuaJevCapReason = (typeof CUA_JEV_CAP_REASONS)[number];

/** A quiet step down that still answers: the agent sees a result, only a worse one. */
export const CUA_FALLBACK_KINDS = ["capture", "tree", "jev"] as const;
export type CuaFallbackKind = (typeof CUA_FALLBACK_KINDS)[number];

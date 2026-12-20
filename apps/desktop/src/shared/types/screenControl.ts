import type { BotId } from "./bots";
import { SCREEN_CONTROL_SESSION_MODES, type ScreenControlSessionMode } from "./cuaScreenControl";

/**
 * "Screen control" on a Scout: the person's side of `cuaScreenControl.ts`. The
 * person picks how far the Scout may go on the screen they look at; the
 * session itself is the co-pilot service's.
 */

/** The picks, in the order of the menu. `background` needs a build whose co-pilot has that mode. */
export const SCREEN_CONTROL_MODES = ["off", "teach", "background", "assist", "drive"] as const;
export type ScreenControlMode = (typeof SCREEN_CONTROL_MODES)[number];
export type ScreenControlActiveMode = Exclude<ScreenControlMode, "off">;

/**
 * - `watching`: nothing on the screen moves.
 * - `acting`: the Scout uses the screen.
 * - `review`: a risky step waits for the person.
 * - `takeover`: the person's hand stopped the Scout, and they still have the screen.
 */
export const SCREEN_CONTROL_PHASES = ["watching", "acting", "review", "takeover"] as const;
export type ScreenControlPhase = (typeof SCREEN_CONTROL_PHASES)[number];

export type ScreenControlState = {
  /** This computer can do it: a Mac or a Windows computer, never a cloud one. */
  supported: boolean;
  /** The person's pick; null until they pick, and then the Scout may ask to start by itself. */
  choice: ScreenControlMode | null;
  /** The mode of the session that runs now; null with none. */
  session: ScreenControlActiveMode | null;
  phase: ScreenControlPhase | null;
  /** True whenever a person hold is active on this Scout's screen, even if the helper exited. */
  heldByPerson?: boolean;
  /** Label of the pending review action, when `phase === "review"`. */
  reviewLabel?: string | null;
  /** Why the last start did not work, for the person. */
  problem: string | null;
  /** The active modes this build has. */
  modes: ScreenControlActiveMode[];
};

/** `turnedOn`: the person just chose a mode for a Scout whose screen control was off. */
export type ScreenControlEvent = { botId: BotId; state: ScreenControlState; turnedOn?: true };

export function isScreenControlMode(value: unknown): value is ScreenControlMode {
  return (SCREEN_CONTROL_MODES as readonly unknown[]).includes(value);
}

/** The active modes of this build, in the order of the menu. */
export function screenControlModesOfBuild(): ScreenControlActiveMode[] {
  const known = new Set<string>(SCREEN_CONTROL_SESSION_MODES);
  return SCREEN_CONTROL_MODES.filter((mode): mode is ScreenControlActiveMode => mode !== "off" && known.has(mode));
}

/** The co-pilot's own id of a pick. Only call it with a mode of `screenControlModesOfBuild`. */
export function screenControlSessionModeOf(mode: ScreenControlActiveMode): ScreenControlSessionMode {
  return mode as ScreenControlSessionMode;
}

/** What the pill says: the session that runs, else the pick. */
export function screenControlShownMode(state: ScreenControlState | null): ScreenControlMode {
  return state?.session ?? state?.choice ?? "off";
}

/** The Scout is on the person's screen, or will be on its next turn. */
export function screenControlIsOn(state: ScreenControlState | null): boolean {
  return screenControlShownMode(state) !== "off";
}

/** A state from another process, read field by field; null when it is not one. */
export function readScreenControlState(value: unknown): ScreenControlState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.supported !== "boolean") return null;
  const active = (mode: unknown): ScreenControlActiveMode | null => (isScreenControlMode(mode) && mode !== "off" ? mode : null);
  return {
    supported: raw.supported,
    choice: isScreenControlMode(raw.choice) ? raw.choice : null,
    session: active(raw.session),
    phase: SCREEN_CONTROL_PHASES.find((phase) => phase === raw.phase) ?? null,
    ...(typeof raw.heldByPerson === "boolean" ? { heldByPerson: raw.heldByPerson } : {}),
    ...(typeof raw.reviewLabel === "string" && raw.reviewLabel ? { reviewLabel: raw.reviewLabel.slice(0, 200) } : {}),
    problem: typeof raw.problem === "string" && raw.problem ? raw.problem.slice(0, 600) : null,
    modes: Array.isArray(raw.modes) ? raw.modes.map(active).filter((mode): mode is ScreenControlActiveMode => mode !== null) : [],
  };
}

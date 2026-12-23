/** Shared utilities for the automations UI. */

import type React from "react";
import { inputCls } from "./designTokens";

/**
 * Legacy aliases. Existing automation call sites use these names; they now
 * resolve to the shared CTO design tokens so chrome, focus rings, and accent
 * colors match the rest of the app. Prefer `./designTokens` in new code.
 */
export const INPUT_CLS = inputCls;
export const INPUT_STYLE: React.CSSProperties = {};
export const CARD_STYLE: React.CSSProperties = {};

/** Extract a human-readable error message from an unknown thrown value. */
export function extractError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Parse a comma-separated input into a trimmed, non-empty string list. */
export function parseList(value: string): string[] {
  return value.split(",").map((entry) => entry.trim()).filter(Boolean);
}

/**
 * A compact relative time for the narrow list ("in 7h", "3d ago"); the full
 * date goes in the tooltip. Null for a missing or unreadable timestamp.
 */
export function compactRelativeTime(iso: string | null | undefined, now = Date.now()): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const delta = ts - now;
  const future = delta > 0;
  const mins = Math.floor(Math.abs(delta) / 60_000);
  let span: string;
  if (mins < 1) return future ? "now" : "just now";
  if (mins < 60) span = `${mins}m`;
  else if (mins < 60 * 24) span = `${Math.floor(mins / 60)}h`;
  else span = `${Math.floor(mins / (60 * 24))}d`;
  return future ? `in ${span}` : `${span} ago`;
}

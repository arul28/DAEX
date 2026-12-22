import type { T3Model } from "./t3Model";
import type { AgentChatSession } from "./types/chat";
import type { BuiltInBrowserSearchEngineId } from "./types/builtInBrowser";

export type T3Preferences = {
  favorites?: T3Model[];
  fontSize?: number;
  searchEngine?: Exclude<BuiltInBrowserSearchEngineId, "custom">;
};

export type T3Project = {
  root: string;
  existing: boolean;
  active: number;
  snoozed: number;
  settled: number;
};

export type T3Review = {
  token: string;
  projects: T3Project[];
  preferences: T3Preferences;
  warnings: string[];
};

export type T3Progress = {
  roots: string[];
  currentRoot?: string;
  total: number;
  copied: number;
  existing: number;
  skipped: number;
  done: boolean;
  stopped: boolean;
  error?: string;
};

export type T3Fork = {
  sourceId: string;
  modelId: string;
  effort?: string;
  requestId: string;
  acceptedTurnCount?: number;
};
export type T3ForkResult =
  | { kind: "ready"; session: AgentChatSession }
  | { kind: "shortened"; kept: number; total: number };

export type T3Request =
  | { action: "detect" }
  | { action: "savePreferences" | "pickPreferences"; token: string }
  | { action: "preview" }
  | { action: "start"; token: string; projects: { root: string; copyChats: boolean }[] }
  | { action: "progress" | "stop"; token: string };

export type T3Result =
  /** An import is still copying, so there is nothing to review yet. */
  | { kind: "running" }
  | { kind: "file"; preferences?: T3Preferences; saved?: boolean }
  | { kind: "detected"; found: boolean }
  | { kind: "review"; review: T3Review }
  | { kind: "progress"; progress: T3Progress };

// History copies have no provider thread or runnable command. Their stable id
// survives sync and restarts without a machine-specific receipt store.
export function isT3History(id: string | null | undefined): id is string {
  return !!id && /^t3-[0-9a-f]{64}$/.test(id);
}

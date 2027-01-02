import { create } from "zustand";

/** What the "Free for you" card can set up in Home's prompt box. */
export type HomeFreePick = "linux" | "mac" | "models";

/** One press on the card, which the prompt box takes once, and the computer the box shows now. */
export const useHomeFreePick = create<{
  asked: HomeFreePick | null;
  computer: "linux" | "mac" | null;
  ask: (pick: HomeFreePick) => void;
}>((set) => ({
  asked: null,
  computer: null,
  ask: (asked) => set({ asked }),
}));

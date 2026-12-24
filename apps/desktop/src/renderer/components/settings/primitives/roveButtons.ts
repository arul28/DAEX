import type { KeyboardEvent } from "react";

/**
 * Roving focus for button groups (`role="tab"` or `role="radio"`): Arrow keys,
 * Home, and End move focus between enabled buttons of that role and activate
 * the button they land on.
 */
export function roveButtons(event: KeyboardEvent<HTMLElement>, role: "tab" | "radio"): void {
  let step = 0;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") step = 1;
  else if (event.key === "ArrowLeft" || event.key === "ArrowUp") step = -1;
  else if (event.key !== "Home" && event.key !== "End") return;
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(`button[role="${role}"]:not(:disabled)`),
  );
  const current = buttons.indexOf(event.target as HTMLButtonElement);
  if (current < 0) return;
  event.preventDefault();
  let index = (current + step + buttons.length) % buttons.length;
  if (event.key === "Home") index = 0;
  if (event.key === "End") index = buttons.length - 1;
  buttons[index]?.focus();
  buttons[index]?.click();
}

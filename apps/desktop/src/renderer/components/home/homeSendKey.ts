import { isImeComposing } from "../../lib/imeComposition";

/**
 * Enter sends from Home. The "Send on Enter" choice belongs to a project's
 * settings, and a Home prompt has no open project, so the default holds.
 */
export const HOME_SEND_ON_ENTER = true;

type HomeKeyEvent = Parameters<typeof isImeComposing>[0] & {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  repeat?: boolean;
};

/** Whether this key press sends, by the composer's own rules, for the plain box shown before it loads. */
export function isHomeSendKey(event: HomeKeyEvent): boolean {
  if (event.key !== "Enter" || event.shiftKey || event.altKey || event.repeat || isImeComposing(event)) return false;
  const withCommand = event.metaKey || event.ctrlKey;
  return HOME_SEND_ON_ENTER ? !withCommand : withCommand;
}

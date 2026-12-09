import { ChatCircleText, Globe, Info, TerminalWindow } from "@phosphor-icons/react";
import { checkboxConfirmDialog } from "../ui/dialog/confirm";
import "./projectTabCloseNotice.css";

/**
 * The notice the first project tab you close puts up: a tab is one view of a
 * project, so closing it stops nothing — chats, terminals and dev servers keep
 * working in the background, and no file is touched.
 *
 * Once per ADE install: the dialog's "Don't show this again when closing tabs"
 * box is ticked already, and answering it records the answer durably
 * (`localStorage`, so it survives restarts and updates). From then on closing a
 * tab is the one-press action people expect. Unticking the box keeps the notice
 * for next time.
 */

const DISMISSED_KEY = "ade.projectTabCloseNotice.v1";
/** When storage is unavailable, one showing this session still means one. */
let dismissedThisSession = false;

function projectTabCloseNoticeDismissed(): boolean {
  if (dismissedThisSession) return true;
  try {
    return window.localStorage.getItem(DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function dismissProjectTabCloseNotice(): void {
  dismissedThisSession = true;
  try {
    window.localStorage.setItem(DISMISSED_KEY, "1");
  } catch {
    // Best effort: the session flag above still keeps it to one showing.
  }
}

const DONT_SHOW_KEY = "dont-show-again";

/** What outlives the tab, in the order a person notices it. */
const KEEPS_RUNNING = [
  { icon: <ChatCircleText size={14} />, what: "Chats and agents", detail: "keep working in the background" },
  { icon: <TerminalWindow size={14} />, what: "Terminals", detail: "stay open, with their output" },
  { icon: <Globe size={14} />, what: "Dev servers", detail: "keep serving the project" },
] as const;

/**
 * Asks before a project tab closes — once per ADE install. Resolves true when
 * the tab may close, and shows nothing at all after the first answer.
 */
export async function confirmProjectTabClose(
  closing: { projectName: string } | { count: number },
): Promise<boolean> {
  if (projectTabCloseNoticeDismissed()) return true;
  const count = "count" in closing ? closing.count : 1;
  const label = "projectName" in closing ? closing.projectName.trim() || "this project" : null;
  const many = count > 1;
  const { confirmed, checked } = await checkboxConfirmDialog({
    title: label != null ? `Close "${label}" project tab?` : `Close ${count} project tabs?`,
    message: many
      ? "The tabs go away. Your work does not."
      : "The tab goes away. Your work does not.",
    tone: "info",
    icon: <Info size={16} weight="bold" />,
    size: "sm",
    confirmLabel: many ? `Close ${count} tabs` : "Close tab",
    cancelLabel: "Keep open",
    checkboxes: [{
      key: DONT_SHOW_KEY,
      label: "Don't show this again when closing tabs",
      defaultChecked: true,
    }],
    children: (
      <>
        <div className="ade-tab-close-keeps">
          {KEEPS_RUNNING.map((row) => (
            <div key={row.what} className="ade-tab-close-keeps-row">
              <span className="ade-tab-close-keeps-icon" aria-hidden="true">{row.icon}</span>
              <span className="ade-tab-close-keeps-text">
                <strong>{row.what}</strong> {row.detail}
              </span>
            </div>
          ))}
        </div>
        <div className="ade-tab-close-keeps-note">
          {many
            ? "They stay in Recent Projects, and no files are deleted."
            : "It stays in Recent Projects, and no files are deleted."}
        </div>
      </>
    ),
  });
  // Only a tab that actually closed counts as the one showing: cancelling keeps
  // the notice lined up for the next try.
  if (confirmed && checked[DONT_SHOW_KEY] !== false) dismissProjectTabCloseNotice();
  return confirmed;
}

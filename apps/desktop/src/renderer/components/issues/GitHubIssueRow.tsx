import type { ReactNode } from "react";
import { relativeWhen } from "../../lib/format";
import { LinearAssigneeAvatar } from "../app/LinearIssueBrowserRows";
import type { GitHubIssueLabel, GitHubIssuePerson } from "./githubIssueStore";
import { IssueTitleText } from "./IssueTitleText";

/** The words of one row in a list of GitHub issues: its state, title, number, age, label colours and who has it. */
export function GitHubIssueRowContent({ icon, title, number, project, when, note, labels = [], person }: {
  icon: ReactNode;
  title: string;
  number: number;
  /** Before the number, in a list of more than one repository. */
  project?: string;
  when: string | null;
  /** In place of the labels: why it can't be picked, or how far it is. */
  note?: string | null;
  labels?: GitHubIssueLabel[];
  person?: GitHubIssuePerson | null;
}) {
  return (
    <>
      <span className="mt-[2px]">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-[12.5px] leading-snug text-fg/90"><IssueTitleText>{title}</IssueTitleText></span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-[color:var(--kit-text-3)]">
          <span className="kit-num shrink-0">{project ? `${project} ` : null}#{number}</span>
          {when ? <><span>·</span><span className="shrink-0">{relativeWhen(when)}</span></> : null}
          {note ? <><span>·</span><span className="truncate">{note}</span></> : labels.slice(0, 3).map((entry) => (
            <span key={entry.name} title={entry.name} className="block h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: entry.color ?? "var(--kit-fill)" }} />
          ))}
        </span>
      </span>
      {person ? <LinearAssigneeAvatar name={person.login} avatarUrl={person.avatarUrl} size={18} /> : null}
    </>
  );
}

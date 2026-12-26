import type { ReactNode } from "react";
import type { AdeAccountStatus } from "../../../../shared/types/account";
import { useGithubAccountApp } from "../../../lib/useGithubAccountApp";
import { useStreamerMode } from "../../../lib/streamerMode";
import { AccountAvatar } from "../../account/AccountAvatar";
import "./youSky.css";

/**
 * Who is signed in, under a sky in the theme's own colour (`--sky-*`). The one
 * banner of the top settings page and of `/account`, painted in CSS.
 */
export function YouSky({ status, line, action }: { status: AdeAccountStatus; line?: ReactNode; action?: ReactNode }) {
  const streamerMode = useStreamerMode();
  const github = useGithubAccountApp();
  const name = streamerMode ? "Your account" : status.name?.trim() || status.email?.trim() || "Your account";
  return (
    <section className="ade-you" data-ph-mask="">
      <div className="ade-you-row">
        <span className="ade-you-face">
          <AccountAvatar status={status} githubLogin={github.status?.githubLogin ?? null} githubConnected={github.connected} size={48} />
        </span>
        <div className="ade-you-words">
          <div className="ade-you-name">{name}</div>
          {line ? <div className="ade-you-line">{line}</div> : null}
        </div>
        {action}
      </div>
    </section>
  );
}

/** The same sky with the sign-in card on it, while nobody is signed in. */
export function SignedOutSky({ children }: { children: ReactNode }) {
  return <section className="ade-you" data-signed-out="true">{children}</section>;
}

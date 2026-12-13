import type { CSSProperties } from "react";
import type { OpenProjectBinding } from "../../../../shared/types";
import { Banner } from "../../ui/notice/Banner";
import { noticeTone } from "../../ui/notice/noticeTones";
import { useGithubRateLimitNotice } from "../state/githubRequestBudgetStore";

/**
 * "GitHub is rate limited, showing saved state" on PR surfaces. The budget
 * read and the words live in `state/githubRequestBudgetStore.ts`.
 */

/** The notice as a quiet inline banner, or nothing while GitHub reads go through. */
export function GithubRateLimitNotice({
  pin,
  style,
}: {
  pin: OpenProjectBinding | null | undefined;
  style?: CSSProperties;
}): JSX.Element | null {
  const text = useGithubRateLimitNotice(pin);
  if (!text) return null;
  return (
    <Banner
      layout="inline"
      announce={false}
      style={style}
      model={{ id: "github-rate-limited", tone: "warning", title: text }}
    />
  );
}

/**
 * The notice as one quiet line, for hover cards and compact panes. Rendered
 * only while the card is open, so it reads the budget only when someone looks.
 */
export function GithubRateLimitLine({
  pin,
  className,
}: {
  pin: OpenProjectBinding | null | undefined;
  className?: string;
}): JSX.Element | null {
  const text = useGithubRateLimitNotice(pin);
  if (!text) return null;
  return (
    <span
      role="note"
      className={className ?? "block px-3 py-1.5 text-[11px] leading-snug"}
      style={{ color: noticeTone("warning").text }}
    >
      {text}
    </span>
  );
}

import { BRAND } from "../../../shared/brand";
import { trustedGithubPageUrl } from "../../../shared/github/githubDirectStateCopy";
import { parseCodedErrorMessage } from "../../lib/codedError";
import { Banner, type NoticeAction } from "../ui/notice";
import { BrandMark } from "../terminals/workToolBrandMarks";

/** GitHub refused to create a repository until the person approves the permission there. */
export const GITHUB_REPO_APPROVAL_CODE = "github_app_repo_create_needs_approval";

const GITHUB_INSTALLATIONS_URL = "https://github.com/settings/installations";

export type GithubRepoApproval = {
  /** GitHub's page to approve the permission on. */
  manageUrl: string;
  /** GitHub's own "New repository" form, with the name filled in. */
  githubNewUrl: string;
};

/**
 * The approval a failed create or publish asks for, or null for any other
 * failure. Takes an error or the text of one: the pages come with an error in
 * the browser, while a desktop call and a chat card keep only its message.
 */
export function githubRepoApprovalOf(failure: unknown, repoName: string): GithubRepoApproval | null {
  const { code, message } = parseCodedErrorMessage(failure);
  if (code !== GITHUB_REPO_APPROVAL_CODE && !/repository creation permission/i.test(message)) return null;
  const pages = failure as { manageUrl?: unknown; githubNewUrl?: unknown } | null;
  const pageOf = (url: unknown) => (typeof url === "string" ? trustedGithubPageUrl(url) : null);
  return {
    manageUrl: pageOf(pages?.manageUrl) ?? GITHUB_INSTALLATIONS_URL,
    githubNewUrl: pageOf(pages?.githubNewUrl) ?? `https://github.com/new?name=${encodeURIComponent(repoName.trim())}`,
  };
}

/** One press to approve on GitHub, or the quiet way round it: an empty repository made there. */
export function GithubRepoApprovalBanner({ approval, retryLabel, extraAction, useExistingRepo }: {
  approval: GithubRepoApproval;
  /** The button of this form that tries again. */
  retryLabel: string;
  extraAction?: NoticeAction;
  useExistingRepo?: () => void;
}) {
  return (
    <Banner
      layout="inline"
      testId="github-repo-approval"
      model={{
        id: "github-repo-approval",
        tone: "info",
        report: false,
        icon: <BrandMark brand="github" size={16} />,
        title: `Let ${BRAND.NAME} create repositories`,
        detail: useExistingRepo
          ? "Approve creation and retry, or create an empty repository with the same owner and visibility. Give DAEX access, then choose Use existing empty repo."
          : `Approve this once on GitHub, then press ${retryLabel} again.`,
        actions: [
          { label: "Approve on GitHub", variant: "solid", href: approval.manageUrl },
          { label: "Create empty repo on GitHub", variant: "link", href: approval.githubNewUrl },
          ...(useExistingRepo ? [{ label: "Use existing empty repo", variant: "link" as const, onClick: useExistingRepo }] : []),
          ...(extraAction ? [extraAction] : []),
        ],
      }}
    />
  );
}

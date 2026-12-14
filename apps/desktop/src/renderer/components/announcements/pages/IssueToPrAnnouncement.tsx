import { CheckCircle, GitPullRequest, Lightning, ListChecks } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/pull-requests.webp";
import owl from "../../../assets/bots/stills-192/owl.webp";
import { BRAND } from "../../../../shared/brand";

/** Issues, lanes, pull requests and automations, as daex.dev shows them (was `issues`). */
export default function IssueToPrAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <GitPullRequest weight="bold" />, name: "Pull requests" }}
      headline="From issue to *merged PR*."
      sentence={`Start from a Linear, Jira or GitHub issue, and each task gets its own lane. Its checks, reviews and merge stay in ${BRAND.NAME}, and automations start agents on a schedule or when something happens.`}
      scout={owl}
      callouts={[
        { spot: "top-left", icon: <ListChecks weight="bold" />, tint: "#5e6ad2", title: "Any issue", detail: "Linear, Jira or GitHub" },
        { spot: "right", icon: <CheckCircle weight="fill" />, tint: TINT.green, title: "Checks and reviews", detail: "Merge when it's ready" },
        { spot: "bottom-left", icon: <Lightning weight="fill" />, tint: TINT.amber, title: "Automations", detail: "On a schedule or an event" },
      ]}
      action={{ tipId: "prs", label: "Open pull requests" }}
      picture={{ src: picture, width: 1600, height: 999, alt: `A pull request in ${BRAND.NAME}, approved with every check passing and ready to merge` }}
    />
  );
}

import { GitFork } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import { MeasureScene } from "./whatsNewScenes";
import { BRAND } from "../../../../shared/brand";

/**
 * Lanes start from a worktree DAEX keeps ready, and slow template steps run in
 * the background. Numbers from #3059 (11,051-file repo, same machine): cold
 * `git worktree add` 987 ms vs a ready lane 41 ms; first `git status`
 * 2,677 ms vs 78 ms. Together 3.66 s vs 0.12 s, about 30 times faster.
 */
export default function ReadyLanesAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <GitFork weight="bold" />, name: "Lanes" }}
      headline="New lanes, *ready in a blink*."
      sentence={`${BRAND.NAME} keeps a worktree ready, so a new lane opens in about a tenth of a second. Slow setup steps run in the background while your agent starts working.`}
      action={{ tipId: "lanes", label: "Make a lane" }}
      scene={(
        <MeasureScene
          badge="30×"
          badgeLabel="faster to a lane you can work in"
          measures={[
            { label: "Make the worktree", before: 987, after: 41, unit: " ms" },
            { label: "First git status", before: 2677, after: 78, unit: " ms" },
            { label: "Both together", before: 3.66, after: 0.12, unit: " s" },
          ]}
          footnote="A repository with 11,051 files, before and after, on the same computer. A repository with submodules or file filters makes its lanes the usual way."
        />
      )}
    />
  );
}

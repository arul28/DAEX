import { describe, expect, it } from "vitest";
import { computeSeenAnnouncementsAccountWrite } from "./announcementSeenSync";
import {
  BETA_AFTER_UPDATE_GAP_MS,
  evaluateAfterUpdateAnnouncement,
  FRESH_MS,
  syncFirstAvailableState,
} from "./announcementSeen";
import { releaseNotesDigest } from "./releaseNotesDigest";

describe("What's New contracts", () => {
  it("prevents ADE Web from writing account-wide seen marks back to the account", () => {
    const remote = { "already-on-desktop": 1_000 };
    const merged = {
      "already-on-desktop": 1_000,
      "new-main-feature": 2_000,
      notch: 2_000,
    };

    // On ADE Web (non-desktop surface): read-only so features deployed early on main
    // or desktop-only pages are never hidden before Desktop ships them.
    expect(
      computeSeenAnnouncementsAccountWrite({
        remote,
        merged,
        foreign: new Set(),
        isWebSurface: true,
      }),
    ).toBeNull();

    // On Desktop: writes own newly seen marks while excluding foreign-account marks.
    expect(
      computeSeenAnnouncementsAccountWrite({
        remote,
        merged: { ...merged, "other-account-page": 500 },
        foreign: new Set(["other-account-page"]),
        isWebSurface: false,
      }),
    ).toEqual(merged);

    // On Desktop: no write when remote already covers all own marks.
    expect(
      computeSeenAnnouncementsAccountWrite({
        remote,
        merged: { ...remote },
        foreign: new Set(),
        isWebSurface: false,
      }),
    ).toBeNull();
  });

  it("rate-limits Beta What's New to once per 24h, rolls up skipped versions, and handles rollbacks safely", () => {
    const t0 = Date.parse("2026-12-09T09:00:00Z");

    // Beta within 24 h of previous announcement: stays quiet (rate-limited).
    const rateLimited = evaluateAfterUpdateAnnouncement({
      version: "1.2.143-beta.2",
      fromVersion: "1.2.143-beta.1",
      lastAnnouncedVersion: "1.2.143-beta.1",
      lastAfterUpdateAt: t0,
      now: t0 + 3 * 60 * 60 * 1000,
    });
    expect(rateLimited).toEqual({
      show: false,
      reason: "beta_rate_limited",
      effectiveFromVersion: null,
    });

    // Beta after 24 h: shows and rolls up effectiveFromVersion back to lastAnnouncedVersion (beta.1).
    const afterDay = evaluateAfterUpdateAnnouncement({
      version: "1.2.143-beta.4",
      fromVersion: "1.2.143-beta.3",
      lastAnnouncedVersion: "1.2.143-beta.1",
      lastAfterUpdateAt: t0,
      now: t0 + BETA_AFTER_UPDATE_GAP_MS + 1_000,
    });
    expect(afterDay).toEqual({
      show: true,
      reason: "due",
      effectiveFromVersion: "1.2.143-beta.1",
    });

    // Rollback (1.2.143-beta.4 -> 1.2.143-beta.3): never pops, and rewinds lastAnnouncedVersion.
    const rollback = evaluateAfterUpdateAnnouncement({
      version: "1.2.143-beta.3",
      fromVersion: "1.2.143-beta.4",
      lastAnnouncedVersion: "1.2.143-beta.4",
      lastAfterUpdateAt: t0,
      now: t0 + BETA_AFTER_UPDATE_GAP_MS * 2,
    });
    expect(rollback).toEqual({
      show: false,
      reason: "rollback_or_same",
      effectiveFromVersion: null,
      rewindLastAnnouncedTo: "1.2.143-beta.3",
    });

    // Rollback when lastAnnouncedVersion is already older than the rollback target
    // must NOT move lastAnnouncedVersion forward over unannounced skipped betas.
    const rollbackPreservesOlder = evaluateAfterUpdateAnnouncement({
      version: "1.2.143-beta.2",
      fromVersion: "1.2.143-beta.3",
      lastAnnouncedVersion: "1.2.143-beta.1",
      lastAfterUpdateAt: t0,
      now: t0 + BETA_AFTER_UPDATE_GAP_MS * 2,
    });
    expect(rollbackPreservesOlder).toEqual({
      show: false,
      reason: "rollback_or_same",
      effectiveFromVersion: null,
    });

    // If a prior rollback left a stale higher lastAnnouncedVersion, a forward update still shows.
    const forwardAfterStaleHigher = evaluateAfterUpdateAnnouncement({
      version: "1.2.143-beta.3",
      fromVersion: "1.2.143-beta.2",
      lastAnnouncedVersion: "1.2.143-beta.5",
      lastAfterUpdateAt: 0,
      now: t0 + BETA_AFTER_UPDATE_GAP_MS * 2,
    });
    expect(forwardAfterStaleHigher).toEqual({
      show: true,
      reason: "due",
      effectiveFromVersion: "1.2.143-beta.2",
      rewindLastAnnouncedTo: "1.2.143-beta.2",
    });
  });

  it("anchors freshness of newly shipped pages to when this machine first received them without reviving old pages", () => {
    const oldPage = { id: "old-october", added: "2026-10-01" };
    const slowRingPage = { id: "new-feature", added: "2026-12-01" };
    const seedNow = Date.parse("2026-12-09T12:00:00Z");

    // First seed on an existing machine keeps existing catalogue pages anchored to their static added date.
    const seeded = syncFirstAvailableState(null, [oldPage], seedNow);
    expect(seeded.changed).toBe(true);
    expect(seeded.state.pages["old-october"]).toBe(Date.parse("2026-10-01T12:00:00Z"));
    expect(seedNow - seeded.state.pages["old-october"]!).toBeGreaterThan(FRESH_MS);

    // 30 days after slowRingPage's static added date, the machine updates to a build that includes it.
    const arrivalNow = Date.parse("2027-01-01T12:00:00Z");
    const updated = syncFirstAvailableState(seeded.state, [oldPage, slowRingPage], arrivalNow);
    expect(updated.changed).toBe(true);
    expect(updated.state.pages["old-october"]).toBe(Date.parse("2026-10-01T12:00:00Z"));
    expect(updated.state.pages["new-feature"]).toBe(arrivalNow);
    // Still fresh 10 days after arrival even though static added date is 41 days old!
    expect((arrivalNow + 10 * 24 * 60 * 60 * 1000) - updated.state.pages["new-feature"]!).toBeLessThanOrEqual(FRESH_MS);
  });

  it("digests rolled-up multi-beta notes for only the skipped betas since fromVersion", () => {
    const beta4Mdx = `---
title: "v1.2.143-beta.4"
description: "Beta build notes for DAEX v1.2.143-beta.4"
---

DAEX 1.2.143-beta.4 is a Beta build. It has the pull requests merged since v1.2.142.

## v1.2.143-beta.4

- fix: four (#104)

## v1.2.143-beta.3

- feat: three (#103)

## v1.2.143-beta.2

- fix: two (#102)

## v1.2.143-beta.1

- feat: one (#101)
`;
    const history = [{ version: "1.2.143-beta.4", markdown: beta4Mdx }];

    // Skipping beta.1 -> beta.4 includes beta.4, beta.3, beta.2 and excludes beta.1.
    const skipped = releaseNotesDigest("1.2.143-beta.4", "1.2.143-beta.1", history);
    expect(skipped?.versionCount).toBe(3);
    expect(skipped?.sections).toEqual([
      {
        title: "Changes",
        items: ["fix: four (#104)", "feat: three (#103)", "fix: two (#102)"],
      },
    ]);

    // Single step beta.3 -> beta.4 includes only beta.4.
    const single = releaseNotesDigest("1.2.143-beta.4", "1.2.143-beta.3", history);
    expect(single?.sections).toEqual([
      {
        title: "Changes",
        items: ["fix: four (#104)"],
      },
    ]);

    // Jumping from stable 1.2.142 -> beta.4 includes all 4 beta slices.
    const fromStable = releaseNotesDigest("1.2.143-beta.4", "1.2.142", history);
    expect(fromStable?.sections[0]?.items).toEqual([
      "fix: four (#104)",
      "feat: three (#103)",
      "fix: two (#102)",
      "feat: one (#101)",
    ]);

    // A 0-PR rebuild whose rolled-up slices are all <= fromVersion returns null (no empty digest).
    const emptyRebuildMdx = `---
title: "v1.2.143-beta.4"
description: "Beta build notes for DAEX v1.2.143-beta.4"
---

DAEX 1.2.143-beta.4 is a Beta build. It has the pull requests merged since v1.2.142.

## v1.2.143-beta.3

- feat: three (#103)
`;
    expect(
      releaseNotesDigest("1.2.143-beta.4", "1.2.143-beta.3", [{ version: "1.2.143-beta.4", markdown: emptyRebuildMdx }]),
    ).toBeNull();
  });
});

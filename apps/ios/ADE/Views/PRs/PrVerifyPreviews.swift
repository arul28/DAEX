#if DEBUG
import SwiftUI

/// Comments as `shared/verify/verifyGithubFormat.ts` writes them
/// (`buildVerifySummaryComment`, `buildVerifyInlineComment`), for the preview
/// screens and the tests. Make them again with those two when the format changes.
enum PrVerifyFixtures {
  static let bugs = #"""
  <!-- daex:verify v=1 kind=summary run=run_42 sha=9bf3a02320ad48176065f5b58c473799e176636f -->

  ### DAEX Verify

  Found 2 bugs, 1 proven by running the code. Reviewed `9bf3a02`.

  | Severity | Bug | Where | Proof |
  | --- | --- | --- | --- |
  | Critical | <code>laneId</code> is lost when two machines \| hold the same lane | [apps/ios/ADE/Views/PRs/PrRemoteMachines.swift:85](https://github.com/ada-l/ADE/blob/9bf3a02320ad48176065f5b58c473799e176636f/apps/ios/ADE/Views/PRs/PrRemoteMachines.swift#L85-L92) | Proven |
  | Medium | The retry loop never stops for a computer that left the account | [apps/ios/ADE/Services/SyncService.swift:10302](https://github.com/ada-l/ADE/blob/9bf3a02320ad48176065f5b58c473799e176636f/apps/ios/ADE/Services/SyncService.swift#L10302) | Confirmed by reading |

  ### Not on a changed line

  #### The retry loop never stops for a computer that left the account

  [apps/ios/ADE/Services/SyncService.swift:10302](https://github.com/ada-l/ADE/blob/9bf3a02320ad48176065f5b58c473799e176636f/apps/ios/ADE/Services/SyncService.swift#L10302)

  <code>retry()</code> checks the connection, not whether the computer is still on the account.

  It asks again every two seconds until the app closes.

  **Confirmed by reading.** No script was run for this one.

  [Open Verify Run in DAEX](https://ade-app.dev/open?type=verify&run=run_42)
  """#

  static let proven = #"""
  <!-- daex:verify v=1 kind=finding run=run_42 finding=f-lane tier=PROVEN severity=critical sha=9bf3a02320ad48176065f5b58c473799e176636f -->

  **Critical: <code>laneId</code> is lost when two machines | hold the same lane**

  When a second computer answers, <code>links&#91;laneId&#93;</code> is replaced instead of merged.

  A PR then opens the **wrong** lane. See a&#91;0] &lt; b and @\#u{200B}octocat, #\#u{200B}12.

  **Proven.** A script failed on this pull request both times and passed without it both times.

  ![The wrong lane opens](https://github.com/user-attachments/assets/c7542908-8982-4bab-b3d0-5d961e4e528f)

  [Recording](https://github.com/user-attachments/assets/83908590-2459-482d-bce8-9fbe8c7b7974)

  <details><summary>Script that shows it</summary>

  ````
  import { merge } from './links.mjs';

  const out = merge([{ id: 'a' }], [{ id: 'a' }]);
  // </details> and ``` in the script
  if (out.length !== 2) console.log('BUG');
  ````

  Run it with:

  ```
  node repro.mjs
  ```

  </details>

  <details><summary>Output with this pull request</summary>

  ```
  BUG
  expected 2 links, got 1
  ```

  </details>

  [Open in DAEX](https://ade-app.dev/open?type=verify&run=run_42)
  """#

  static let verified = #"""
  <!-- daex:verify v=1 kind=finding run=run_42 finding=f-retry tier=VERIFIED_STATIC severity=medium sha=9bf3a02320ad48176065f5b58c473799e176636f -->

  **Medium: The retry loop never stops for a computer that left the account**

  <code>retry()</code> checks the connection, not whether the computer is still on the account.

  It asks again every two seconds until the app closes.

  **Confirmed by reading.** No script was run for this one.

  [Open in DAEX](https://ade-app.dev/open?type=verify&run=run_42)
  """#

  static let clean = #"""
  <!-- daex:verify v=1 kind=summary run=run_42 sha=9bf3a02320ad48176065f5b58c473799e176636f -->

  ### DAEX Verify

  Found no bugs. 1 bug found earlier is fixed. Reviewed `9bf3a02`.

  [Open Verify Run in DAEX](https://ade-app.dev/open?type=verify&run=run_42)
  """#

  static let incomplete = #"""
  <!-- daex:verify v=1 kind=summary run=run_42 sha=9bf3a02320ad48176065f5b58c473799e176636f -->

  ### DAEX Verify

  Found no bugs, but not everything was checked, so this is not a clean result. Reviewed `9bf3a02`.

  [Open Verify Run in DAEX](https://ade-app.dev/open?type=verify&run=run_42)
  """#

  static let failed = #"""
  <!-- daex:verify v=1 kind=summary run=run_42 sha=9bf3a02320ad48176065f5b58c473799e176636f -->

  ### DAEX Verify

  The review did not finish, so this is not a clean result. Reviewed `9bf3a02`.

  [Open Verify Run in DAEX](https://ade-app.dev/open?type=verify&run=run_42)
  """#

  static let app = "daex-for-github"

  static func thread(_ id: String, _ body: String, path: String, line: Int, ago: TimeInterval) -> PrReviewThread {
    let at = PrFlatPreviewData.iso(ago)
    return PrReviewThread(
      id: id, isResolved: false, isOutdated: false, path: path, line: line, originalLine: line,
      startLine: nil, originalStartLine: nil, diffSide: "RIGHT", url: nil, createdAt: at, updatedAt: at,
      comments: [PrReviewThreadComment(id: "\(id)-c1", author: app, authorAvatarUrl: nil, authorIsBot: true, body: body, url: nil, createdAt: at, updatedAt: at)]
    )
  }
}

extension PrFlatPreviewData {
  /// The open PR after a Verify review: its summary, the proven bug's thread,
  /// its check, and a person's comment that copies a clean summary.
  static func verifyModel() -> PrDuoDetailModel {
    var model = duoModel()
    let pr = pr(state: "open")
    var snapshot = snapshot()
    snapshot.comments += [
      PrComment(id: "v1", author: PrVerifyFixtures.app, authorIsBot: true, body: PrVerifyFixtures.bugs, source: "issue", createdAt: iso(3 * day), updatedAt: iso(2 * hour)),
      PrComment(id: "v2", author: "mallory", authorIsBot: false, body: PrVerifyFixtures.clean, source: "issue", createdAt: iso(hour)),
    ]
    let found = PrVerifyFixtures.thread("verify-1", PrVerifyFixtures.proven, path: "apps/ios/ADE/Views/PRs/PrRemoteMachines.swift", line: 92, ago: 2 * hour)
    let inputs = prDigestInputs(pr: pr, snapshot: snapshot, reviewThreads: threads + [found], activity: activity, bodySections: [])
    model.digest = buildPrConversationDigest(commits: inputs.commits, entries: inputs.entries, story: inputs.story)
    model.verifySummaries = model.digest.verifySummaries
    model.threadsById[found.id] = found
    model.checks.append(PrCheck(name: "\(Brand.name) Verify", status: "completed", conclusion: "neutral", detailsUrl: prVerifyRunURL("run_42")?.absoluteString, startedAt: nil, completedAt: nil))
    return model
  }
}

/// `-adePreviewScreen pr-verify-cards`: every state of the card.
struct PrVerifyCardsPreviewHost: View {
  @State private var folds: PrVerifyFolds = {
    var folds = PrVerifyFolds()
    folds.toggle("repro:f-lane")
    return folds
  }()

  private func entry(_ body: String, path: String? = nil, line: Int? = nil) -> PrDigestEntry {
    PrDigestEntry(id: body, kind: path == nil ? .comment : .thread, author: PrVerifyFixtures.app, authorIsBot: true, at: PrFlatPreviewData.iso(7_200), body: body, path: path, line: line)
  }

  var body: some View {
    let cards = [
      entry(PrVerifyFixtures.clean),
      entry(PrVerifyFixtures.incomplete),
      entry(PrVerifyFixtures.verified, path: "apps/ios/ADE/Services/SyncService.swift", line: 10302),
      entry(PrVerifyFixtures.proven, path: "apps/ios/ADE/Views/PRs/PrRemoteMachines.swift", line: 92),
    ].compactMap(prVerifyPayload)
    List {
      ForEach(Array(cards.enumerated()), id: \.offset) { _, card in
        PrVerifyCardView(payload: card, at: PrFlatPreviewData.iso(7_200), folds: $folds)
          .adeFlatRow(insets: EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16), separator: .hidden)
      }
    }
    .adeFlatList()
  }
}

#Preview("PR · Verify cards") { PrVerifyCardsPreviewHost() }
#endif

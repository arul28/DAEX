import XCTest
@testable import ADE

/// The phone's side of the contract with DAEX Verify: what it writes on GitHub,
/// who may have written it, its links, and the answer sent back.
final class PrVerifyTests: XCTestCase {
  private let app = PrVerifyFixtures.app
  private let sha = "9bf3a02320ad48176065f5b58c473799e176636f"

  private func entry(
    _ id: String, _ body: String, author: String = PrVerifyFixtures.app, bot: Bool? = true,
    kind: PrDigestEntry.Kind = .comment, path: String? = nil, line: Int? = nil
  ) -> PrDigestEntry {
    PrDigestEntry(id: id, kind: kind, author: author, authorIsBot: bot, at: "2027-01-02T10:00:00Z", body: body, path: path, line: line)
  }

  func testReadsASummaryAsTheServerWritesIt() throws {
    let card = try XCTUnwrap(parsePrVerifyMarker(PrVerifyFixtures.bugs))
    XCTAssertEqual(card.marker, PrVerifyMarker(runId: "run_42", sha: sha, finding: nil))
    XCTAssertEqual(card.outcome, .bugs(total: 2, proven: 1))
    XCTAssertEqual(card.verdict, "Found 2 bugs, 1 proven by running the code.")
    XCTAssertEqual(card.bugs.map(\.title), [
      "laneId is lost when two machines | hold the same lane",
      "The retry loop never stops for a computer that left the account",
    ])
    XCTAssertEqual(card.bugs.map(\.file), ["apps/ios/ADE/Views/PRs/PrRemoteMachines.swift", "apps/ios/ADE/Services/SyncService.swift"])
    XCTAssertEqual(card.bugs.map(\.line), [85, 10302])
    XCTAssertEqual(card.bugs.map(\.severity), [.critical, .medium])
    XCTAssertEqual(card.bugs.map(\.tier), [.proven, .verifiedStatic])
    // Only the bug on no changed line is written out in the summary.
    XCTAssertNil(card.bugs[0].explanation)
    XCTAssertEqual(
      card.bugs[1].explanation.map { String($0.characters) },
      "retry() checks the connection, not whether the computer is still on the account.\n\nIt asks again every two seconds until the app closes."
    )
    XCTAssertEqual(parsePrVerifyMarker(PrVerifyFixtures.bugs.replacingOccurrences(of: "\n", with: "\r\n")), card)
  }

  func testReadsSummaryVisualProofAndAllowsHostedDaexProofUrls() throws {
    let shot = "https://account.ade-app.dev/pr-proof/0123456789abcdef0123456789abcdef.png"
    let video = "https://ade-account-directory-production.arulsharma1028.workers.dev/pr-proof/fedcba9876543210fedcba9876543210.mp4"
    let body = #"""
    <!-- daex:verify v=1 kind=summary run=run_42 sha=\#(sha) media=2 proof=always -->

    ### DAEX Verify

    Found 1 bug, 1 proven by running the code. Reviewed `9bf3a02`.

    | Severity | Bug | Where | Proof |
    | --- | --- | --- | --- |
    | High | Promo click leaves total stale | [src/Cart.tsx:12](https://github.com/ada-l/ADE/blob/\#(sha)/src/Cart.tsx#L12) | Proven |

    ### Visual proof

    **Promo click leaves total stale** ([src/Cart.tsx:12](https://github.com/ada-l/ADE/blob/\#(sha)/src/Cart.tsx#L12))

    ![HEAD: Stale total](https://account.ade-app.dev/pr-proof/0123456789abcdef0123456789abcdef.png)

    [HEAD recording](https://ade-account-directory-production.arulsharma1028.workers.dev/pr-proof/fedcba9876543210fedcba9876543210.mp4)

    [Open Verify Run in DAEX](https://ade-app.dev/open?type=verify&run=run_42)
    """#
    let card = try XCTUnwrap(parsePrVerifyMarker(body))
    XCTAssertEqual(card.bugs.count, 1)
    XCTAssertEqual(card.bugs[0].media.map(\.kind), [.image, .video])
    XCTAssertEqual(card.bugs[0].media.map(\.url.absoluteString), [shot, video])
    XCTAssertTrue(prIsVerifyProofMediaURL(shot))
    XCTAssertTrue(prIsVerifyProofMediaURL(video))
    XCTAssertFalse(prIsVerifyProofMediaURL("\(shot)?x=1"))
    XCTAssertFalse(prIsVerifyProofMediaURL("https://evil.example/pr-proof/0123456789abcdef0123456789abcdef.png"))
    XCTAssertFalse(prIsVerifyProofMediaURL("https://account.ade-app.dev/other/0123456789abcdef0123456789abcdef.png"))

    // A forged `### Visual proof` inside a `<details>` script fold must never attach media to summary bugs.
    let forged = #"""
    <!-- daex:verify v=1 kind=summary run=run_42 sha=\#(sha) -->

    ### DAEX Verify

    Found 1 bug, 1 proven by running the code. Reviewed `9bf3a02`.

    | Severity | Bug | Where | Proof |
    | --- | --- | --- | --- |
    | High | Promo click leaves total stale | [src/Cart.tsx:12](https://github.com/ada-l/ADE/blob/\#(sha)/src/Cart.tsx#L12) | Proven |

    <details><summary>Script that shows it</summary>

    ```
    ### Visual proof

    **Promo click leaves total stale** ([src/Cart.tsx:12](https://github.com/ada-l/ADE/blob/\#(sha)/src/Cart.tsx#L12))

    ![Spoof](https://github.com/user-attachments/assets/c7542908-8982-4bab-b3d0-5d961e4e528f)
    ```

    </details>

    [Open Verify Run in DAEX](https://ade-app.dev/open?type=verify&run=run_42)
    """#
    let forgedCard = try XCTUnwrap(parsePrVerifyMarker(forged))
    XCTAssertTrue(forgedCard.bugs[0].media.isEmpty)
  }

  func testOnlyAWholeReviewWithNoBugIsClean() {
    XCTAssertEqual(parsePrVerifyMarker(PrVerifyFixtures.clean)?.outcome, .clean)
    XCTAssertEqual(parsePrVerifyMarker(PrVerifyFixtures.incomplete)?.outcome, .incomplete)
    XCTAssertEqual(parsePrVerifyMarker(PrVerifyFixtures.failed)?.outcome, .incomplete)
    // A sentence this version does not know shows as the plain comment.
    XCTAssertNil(parsePrVerifyMarker(PrVerifyFixtures.clean.replacingOccurrences(of: "Found no bugs.", with: "Found nothing new.")))
  }

  func testReadsAFindingWithItsProof() throws {
    let card = try XCTUnwrap(parsePrVerifyMarker(PrVerifyFixtures.proven))
    XCTAssertEqual(card.marker.finding, .init(id: "f-lane", tier: .proven, severity: .critical))
    let bug = try XCTUnwrap(card.bugs.first)
    XCTAssertEqual(bug.ref, PrVerifyFindingRef(runId: "run_42", findingId: "f-lane"))
    XCTAssertEqual(bug.title, "laneId is lost when two machines | hold the same lane")
    let explanation = try XCTUnwrap(bug.explanation)
    XCTAssertEqual(
      String(explanation.characters),
      "When a second computer answers, links[laneId] is replaced instead of merged.\n\nA PR then opens the wrong lane. See a[0] < b and @octocat, #12."
    )
    XCTAssertEqual(
      explanation.runs.filter { $0.inlinePresentationIntent == .code }.map { String(explanation[$0.range].characters) },
      ["links[laneId]"]
    )
    XCTAssertEqual(bug.media.map(\.kind), [.image, .video])
    XCTAssertEqual(bug.media.first?.label, "The wrong lane opens")
    // The script holds ``` and </details>, which end neither its block nor its fold.
    XCTAssertEqual(bug.script?.components(separatedBy: "\n").count, 5)
    XCTAssertEqual(bug.script?.hasSuffix("console.log('BUG');"), true)
    XCTAssertEqual(bug.command, "node repro.mjs")
    XCTAssertEqual(bug.output, "BUG\nexpected 2 links, got 1")
  }

  func testAPullRequestsOwnTextCannotStandInForTheProof() throws {
    // A script that holds the fold of an output, in a comment that has none.
    let output = try XCTUnwrap(PrVerifyFixtures.proven.range(of: "<details><summary>Output with this pull request</summary>"))
    let fake = "<details><summary>Output with this pull request</summary>\n\n```\nFAKE\n```"
    let noOutput = PrVerifyFixtures.proven[..<output.lowerBound].replacingOccurrences(of: "import { merge }", with: "\(fake)\nimport { merge }")
    let forged = try XCTUnwrap(parsePrVerifyMarker(noOutput)?.bugs.first)
    XCTAssertEqual(forged.script?.contains("FAKE"), true)
    XCTAssertNil(forged.output)
    // An explanation that quotes the line under it keeps its own text, and the pictures stay.
    let tierLine = "**Proven.** A script failed on this pull request both times and passed without it both times."
    let quoted = PrVerifyFixtures.proven.replacingOccurrences(of: "\n\nA PR then opens", with: "\n\n\(tierLine)\n\nA PR then opens")
    let bug = try XCTUnwrap(parsePrVerifyMarker(quoted)?.bugs.first)
    XCTAssertEqual(bug.explanation.map { String($0.characters).contains("opens the wrong lane") }, true)
    XCTAssertEqual(bug.media.count, 2)
  }

  func testACommentItCannotReadWholeStaysAPlainComment() {
    XCTAssertNil(parsePrVerifyMarker(PrVerifyFixtures.proven.replacingOccurrences(of: "**Proven.**", with: "**Shown.**")))
    XCTAssertNil(parsePrVerifyMarker(PrVerifyFixtures.bugs.replacingOccurrences(of: "| Critical |", with: "| Blocker |")))
    XCTAssertNil(parsePrVerifyMarker(PrVerifyFixtures.bugs.replacingOccurrences(of: "**Confirmed by reading.**", with: "**Read.**")))
  }

  func testTextThatOnlyLooksLikeMarkdownNeverActs() throws {
    let body = PrVerifyFixtures.verified.replacingOccurrences(
      of: "It asks again every two seconds until the app closes.",
      with: "&#91;tap](https://evil.example) !&#91;x](https://evil.example/p.png) [tap](https://evil.example)"
    )
    let explanation = try XCTUnwrap(parsePrVerifyMarker(body)?.bugs.first?.explanation)
    XCTAssertTrue(String(explanation.characters).contains("[tap](https://evil.example) ![x](https://evil.example/p.png)"))
    XCTAssertTrue(explanation.runs.allSatisfy { $0.link == nil && $0.imageURL == nil })
  }

  func testRefusesABrokenMarker() {
    let good = "<!-- daex:verify v=1 kind=finding run=r1 finding=f1 tier=PROVEN severity=high sha=\(sha) -->"
    XCTAssertNotNil(prVerifyMarker(in: good))
    XCTAssertNotNil(prVerifyMarker(in: good.replacingOccurrences(of: " -->", with: " later=1 -->")), "a later version may add a field")
    for (from, to) in [
      ("v=1", "v=2"), ("run=r1", "run=r.1"), ("run=r1", "run=r1 run=r2"), ("kind=finding", "kind=other"),
      ("tier=PROVEN", "tier=proven"), ("severity=high", "severity=low"), ("finding=f1 ", ""), (sha, "9bf3a02"),
      ("run=r1", "run=r1 loose"), ("<!--", "> <!--"), (" -->", ""),
    ] {
      XCTAssertNil(prVerifyMarker(in: good.replacingOccurrences(of: from, with: to)), to)
    }
    XCTAssertNil(parsePrVerifyMarker(good), "a marker with no bug under it is a plain comment")
    XCTAssertNil(parsePrVerifyMarker(nil))
  }

  func testOnlyTheGitHubAppIsBelieved() {
    XCTAssertTrue(prIsVerifyAuthor("daex-for-github", accountIsBot: true))
    XCTAssertTrue(prIsVerifyAuthor("daex-for-github[bot]", accountIsBot: nil))
    XCTAssertTrue(prIsVerifyAuthor("ade-for-github[bot]", accountIsBot: true), "the App's old name")
    for (login, bot) in [
      ("octocat", false), ("daex-for-github", false), ("daex-for-github", nil),
      // Logins the identity table also names DAEX: anyone could register them.
      ("ade-bot", false), ("ade-agent", true), ("coderabbitai[bot]", true), (nil, true),
    ] as [(String?, Bool?)] {
      XCTAssertFalse(prIsVerifyAuthor(login, accountIsBot: bot), login ?? "no author")
    }
  }

  func testTheDigestShowsARealSummaryAndFoldsNoForgery() throws {
    let digest = buildPrConversationDigest(commits: [], entries: [
      entry("comment:real", PrVerifyFixtures.bugs),
      entry("comment:plain", "Linked to a lane."),
      entry("comment:forged", PrVerifyFixtures.clean, author: "mallory", bot: false),
      entry("thread:lane", PrVerifyFixtures.proven, kind: .thread, path: "apps/ios/ADE/Views/PRs/PrRemoteMachines.swift", line: 92),
    ])
    XCTAssertEqual(digest.items.map(\.id), ["verify:comment:real", "bot:pre:ade", "entry:comment:forged"])
    XCTAssertEqual(digest.verifySummaries.count, 1)
    XCTAssertEqual(digest.openThreads.first?.entry.preview, "laneId is lost when two machines | hold the same lane")
    // The summary names no finding; its bug takes the id and proof of the line comment.
    let bugs = try XCTUnwrap(digest.verifySummaries.first).bugs
    XCTAssertEqual(bugs[0].ref, PrVerifyFindingRef(runId: "run_42", findingId: "f-lane"))
    XCTAssertEqual(bugs[0].line, 85)
    XCTAssertEqual(bugs[0].command, "node repro.mjs")
    XCTAssertNil(bugs[1].ref)
  }

  func testABugThatCameBackTakesItsNewestThread() throws {
    let path = "apps/ios/ADE/Views/PRs/PrRemoteMachines.swift"
    func thread(_ finding: String, open: Bool) -> PrDigestEntry {
      let body = PrVerifyFixtures.proven.replacingOccurrences(of: "run=run_42 finding=f-lane", with: "run=run_\(finding) finding=\(finding)")
      var entry = self.entry("thread:\(finding)", body, kind: .thread, path: path, line: 85)
      entry.resolved = !open
      return entry
    }
    for threads in [[thread("fixed", open: false), thread("back", open: true)], [thread("back", open: true), thread("fixed", open: false)]] {
      let digest = buildPrConversationDigest(commits: [], entries: [entry("comment:real", PrVerifyFixtures.bugs)] + threads)
      XCTAssertEqual(digest.verifySummaries.first?.bugs.first?.ref?.findingId, "back")
    }
  }

  func testAnOldSummaryNeverSpeaksForANewerCheck() throws {
    let summary = try XCTUnwrap(parsePrVerifyMarker(PrVerifyFixtures.clean))
    func check(_ name: String, _ run: String, by app: String? = nil, at: String? = nil) -> PrCheck {
      PrCheck(name: name, status: "completed", conclusion: "neutral", detailsUrl: "https://ade-app.dev/open?type=verify&run=\(run)", startedAt: at, completedAt: nil, appSlug: app)
    }
    func section(_ checks: [PrCheck], _ summaries: [PrVerifyPayload], head: String? = nil) -> PrVerifyCheckSection? {
      prVerifyCheckSection(checks: checks, summaries: summaries, headSha: head)
    }
    let newer = check("DAEX Verify", "run_43")
    XCTAssertEqual(section([check("DAEX Verify", "run_42")], [summary]), .summary(summary))
    XCTAssertEqual(section([newer], [summary]), .check(newer))
    XCTAssertNil(section([], [summary]), "nothing says it is about the current commit")
    XCTAssertNil(section([check("lint", "run_42")], []))
    let first = check("DAEX Verify", "run_42", at: "2027-01-02T10:00:00Z")
    let second = check("DAEX Verify", "run_43", at: "2027-01-02T11:00:00Z")
    XCTAssertEqual(section([first, second], [summary]), .check(second))
    var queued = check("DAEX Verify", "run_43")
    queued.status = "queued"
    XCTAssertEqual(section([queued, first], [summary]), .check(queued))
    // A push after the review: its "Clean" is not about the new commit.
    XCTAssertEqual(section([], [summary], head: sha), .summary(summary))
    XCTAssertNil(section([], [summary], head: String(repeating: "a", count: 40)))
    // A workflow's or a status's check with the same name neither hides nor replaces the review.
    for app in ["github-actions", "commit_status"] {
      XCTAssertEqual(section([check("DAEX Verify", "run_43", by: app)], [summary], head: sha), .summary(summary))
      XCTAssertNil(section([check("DAEX Verify", "run_42", by: app)], []))
    }
    XCTAssertEqual(section([check("DAEX Verify", "run_42", by: "daex-for-github")], [summary]), .summary(summary))
  }

  // MARK: Links

  func testVerifyLinksNameWhatTheDesktopsDo() throws {
    func link(_ raw: String) throws -> ADEVerifyLink? {
      let url = try XCTUnwrap(URL(string: raw))
      let query = ADEDeepLinkURLParsing.adeQueryValues(from: try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)))
      return ADEDeepLinkURLParsing.verifyLink(path: url.scheme == "https" ? [] : url.pathComponents.filter { $0 != "/" }, query: query)
    }
    let pushed = try XCTUnwrap(link("https://ade-app.dev/open?type=verify&run=run_42&repo=ada_corp/ADE&pr=7"))
    XCTAssertEqual(pushed.runId, "run_42")
    XCTAssertEqual(pushed.repo?.owner, "ada_corp")
    XCTAssertEqual(pushed.prNumber, 7)
    XCTAssertEqual(try link("daex://verify/run/run_42/chat/s1")?.runId, "run_42")
    XCTAssertEqual(try link("daex://verify/repo/ada-l/ADE")?.repo?.name, "ADE")
    XCTAssertNotNil(try link("daex://verify"))
    for broken in ["daex://verify/run", "daex://verify/run/a%20b", "daex://verify/other/x", "daex://verify/repo/ada-l/..", "https://ade-app.dev/open?type=verify&repo=ada-l"] {
      XCTAssertNil(try link(broken), broken)
    }
    XCTAssertEqual(ADEDeepLinkURLParsing.verifyRunId(fromLink: prVerifyRunURL("run_42")?.absoluteString), "run_42")
    XCTAssertNil(ADEDeepLinkURLParsing.verifyRunId(fromLink: "https://evil.example/open?type=verify&run=run_42"))
  }

  @MainActor
  func testAVerifyLinkOpensThePullRequestsChecksOrGoesToTheComputer() throws {
    let previousShared = SyncService.shared
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: folder)
    let service = SyncService(database: database)
    SyncService.shared = service
    var sentToMac: [String] = []
    let observer = NotificationCenter.default.addObserver(forName: .adeSendToMacRequested, object: nil, queue: nil) { note in
      sentToMac.append(note.userInfo?["url"] as? String ?? "")
    }
    defer {
      NotificationCenter.default.removeObserver(observer)
      SyncService.shared = previousShared
      database.close()
    }

    for raw in [
      "https://ade-app.dev/open?type=verify&run=run_42&repo=ada-l/ADE&pr=1367",
      "daex://verify/run/run_42?repo=ada-l/ADE&pr=1367",
      "daex://verify/repo/ada-l/ADE?pr=1367",
    ] {
      service.requestedPrNavigation = nil
      // As a push carries it.
      DeepLinkRouter.shared.handleNotificationUserInfo(["deepLink": raw])
      let request = try XCTUnwrap(service.requestedPrNavigation, raw)
      XCTAssertEqual(request.target, .githubNumber(1367, repoOwner: "ada-l", repoName: "ADE"), raw)
      XCTAssertEqual(request.detailTab, .checks, raw)
    }
    XCTAssertEqual(sentToMac, [])

    service.requestedPrNavigation = nil
    let run = "https://ade-app.dev/open?type=verify&run=run_42"
    DeepLinkRouter.shared.handle(try XCTUnwrap(URL(string: run)))
    XCTAssertEqual(sentToMac, [run])
    DeepLinkRouter.shared.handle(try XCTUnwrap(URL(string: "daex://verify/run/a%20b?repo=ada-l/ADE&pr=1367")))
    XCTAssertEqual(sentToMac, [run])
    XCTAssertNil(service.requestedPrNavigation)
  }

  // MARK: The answer

  @MainActor
  func testAnAnswerReachesItsFindingAndIsTakenBackWhenItFails() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [CloudAccountStubProtocol.self]
    let client = CloudServerClient(baseURL: URL(string: "https://account.test")!, token: "account", session: URLSession(configuration: config))
    CloudAccountStubProtocol.reset()
    defer { CloudAccountStubProtocol.reset() }
    let finding = PrVerifyFindingRef(runId: "run_42", findingId: "f-lane")
    var failure: CloudServerClient.Failure?
    let store = VerifyFeedbackStore(send: { finding, intended in
      if let failure { throw failure }
      try await client.verifyFeedback(finding, intended: intended)
    }, read: { _ in [] })
    func sent() throws -> [String: Any]? {
      try JSONSerialization.jsonObject(with: XCTUnwrap(CloudAccountStubProtocol.body)) as? [String: Any]
    }

    await store.setIntended(true, for: finding)
    XCTAssertEqual(CloudAccountStubProtocol.request?.httpMethod, "POST")
    XCTAssertEqual(CloudAccountStubProtocol.request?.url?.path, "/cloud/verify/runs/run_42/findings/f-lane/feedback")
    XCTAssertEqual(try sent()?["feedback"] as? String, "intended_behavior")
    XCTAssertEqual(store.intended, [finding])

    failure = .transport
    await store.setIntended(false, for: finding)
    XCTAssertEqual(store.intended, [finding])
    XCTAssertNotNil(store.errors[finding])
    XCTAssertTrue(store.sending.isEmpty)

    failure = nil
    await store.setIntended(false, for: finding)
    XCTAssertEqual(try sent()?["feedback"] as? NSNull, NSNull())
    XCTAssertTrue(store.intended.isEmpty)
    XCTAssertNil(store.errors[finding])
  }

  @MainActor
  func testTheNextAccountSeesNoAnswerOfTheLast() async {
    let finding = PrVerifyFindingRef(runId: "run_42", findingId: "f-lane")
    var signsOut = false
    var store: VerifyFeedbackStore!
    store = VerifyFeedbackStore(send: { _, _ in
      guard signsOut else { return }
      store.reset()
      throw CloudServerClient.Failure.unauthorized
    }, read: { _ in
      store.reset()
      return [finding]
    })
    await store.setIntended(true, for: finding)
    XCTAssertEqual(store.intended, [finding])
    // Taking it back fails after the account is gone: it must not come back.
    signsOut = true
    await store.setIntended(false, for: finding)
    XCTAssertTrue(store.intended.isEmpty)
    XCTAssertTrue(store.errors.isEmpty)
    XCTAssertTrue(store.sending.isEmpty)
    // Nor do the last account's saved answers arrive late.
    await store.restore(runId: "run_42")
    XCTAssertTrue(store.intended.isEmpty)
  }

  @MainActor
  func testASavedAnswerComesBackAndNeverUndoesANewerOne() async {
    let old = PrVerifyFindingRef(runId: "run_42", findingId: "f-old")
    let changed = PrVerifyFindingRef(runId: "run_42", findingId: "f-changed")
    var store: VerifyFeedbackStore!
    store = VerifyFeedbackStore(send: { _, _ in }, read: { _ in
      // Answered and taken back while the older copy is on its way.
      await store.setIntended(true, for: changed)
      await store.setIntended(false, for: changed)
      return [old, changed]
    })
    await store.restore(runId: "run_42")
    XCTAssertEqual(store.intended, [old])
  }
}

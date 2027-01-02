import Foundation

// What DAEX Verify writes on a pull request, read back into a native card. The
// format is the desktop's `shared/verify/verifyGithubFormat.ts` (the marker and
// both comments) and `verifyRoutes.ts` (the run link); change them together.

// MARK: - The marker

enum PrVerifyTier: String, Equatable {
  /// A script failed twice on the pull request and passed twice without it.
  case proven = "PROVEN"
  /// Read and confirmed. Nothing was run.
  case verifiedStatic = "VERIFIED_STATIC"
}

enum PrVerifySeverity: String, Equatable {
  case critical, high, medium
}

struct PrVerifyMarker: Equatable {
  struct Finding: Equatable {
    let id: String
    let tier: PrVerifyTier
    let severity: PrVerifySeverity
  }

  let runId: String
  let sha: String
  /// Nil on a summary.
  let finding: Finding?
}

/// The marker a comment starts with, or nil (`parseVerifyMarkerFromComment`).
/// Only the start counts, so a reply that quotes the comment has none. Anyone
/// can type one: ask `prIsVerifyAuthor` before showing a comment as Verify's.
func prVerifyMarker(in body: String?) -> PrVerifyMarker? {
  guard let body, let text = body.prefixMatch(of: #/\s*<!--\s*daex:verify\s([^<>]{1,600}?)-->/#)?.1 else { return nil }
  var fields: [String: String] = [:]
  for word in text.split(whereSeparator: \.isWhitespace) {
    guard let field = word.wholeMatch(of: #/([a-z][a-z0-9_]{0,30})=([A-Za-z0-9_.\-]{1,100})/#),
          fields.updateValue(String(field.2), forKey: String(field.1)) == nil else { return nil }
  }
  guard fields["v"] == "1",
        let runId = fields["run"], ADEDeepLinkURLParsing.isVerifyId(runId),
        let sha = fields["sha"], sha.wholeMatch(of: #/[0-9a-f]{40}/#) != nil else { return nil }
  switch fields["kind"] {
  case "summary":
    return PrVerifyMarker(runId: runId, sha: sha, finding: nil)
  case "finding":
    guard let id = fields["finding"], ADEDeepLinkURLParsing.isVerifyId(id),
          let tier = fields["tier"].flatMap(PrVerifyTier.init(rawValue:)),
          let severity = fields["severity"].flatMap(PrVerifySeverity.init(rawValue:)) else { return nil }
    return PrVerifyMarker(runId: runId, sha: sha, finding: .init(id: id, tier: tier, severity: severity))
  default:
    return nil
  }
}

/// Whether GitHub says DAEX's GitHub App wrote this. Stricter than
/// `PrAuthorIdentity.kind`, which also names a few logins a person can register
/// and takes a distinctive login without GitHub's word that it is an app.
func prIsVerifyAuthor(_ login: String?, accountIsBot: Bool?) -> Bool {
  let identity = PrAuthorIdentity.classify(login, accountIsBot: accountIsBot)
  // No person's login can hold a bracket.
  let isApp = accountIsBot == true || identity.login.lowercased().hasSuffix("[bot]")
  return isApp && identity.kind == "ade" && Brand.githubAppSlugs.contains(identity.normalizedLogin)
}

// MARK: - The card's content

/// Which bug an answer ("this is intended") is about.
struct PrVerifyFindingRef: Hashable {
  let runId: String
  let findingId: String
}

struct PrVerifyBug: Equatable, Identifiable {
  let id: String
  /// Nil when no line comment shows the bug: a summary names no finding.
  var ref: PrVerifyFindingRef?
  let severity: PrVerifySeverity
  let tier: PrVerifyTier
  let title: String
  var file: String?
  var line: Int?
  var explanation: AttributedString?
  var media: [PrDescriptionMedia] = []
  var script: String?
  /// Said in place of a script too long for a comment.
  var scriptNote: String?
  var command: String?
  /// What the script printed with the pull request. The output without it is
  /// kept only in the run.
  var output: String?

  /// `SyncService.swift:42`, or the file name alone.
  var location: String? {
    guard let file, !file.isEmpty else { return nil }
    return line.map { "\(prFileName(file)):\($0)" } ?? prFileName(file)
  }
}

enum PrVerifyOutcome: Equatable {
  case bugs(total: Int, proven: Int)
  case clean
  /// No bug found, but the review did not finish or did not check everything.
  case incomplete
}

/// One Verify comment: the summary of a review, or one bug on a line.
struct PrVerifyPayload: Equatable {
  let marker: PrVerifyMarker
  let outcome: PrVerifyOutcome
  /// The summary's own sentence, without the commit: "Found 2 bugs, 1 proven…".
  let verdict: String
  var bugs: [PrVerifyBug]
  /// When the comment was written, where its conversation says so.
  var at: String? = nil

  var isSummary: Bool { marker.finding == nil }
  var shortSha: String { String(marker.sha.prefix(7)) }

  /// Bugs the comment had no room to list.
  var unlistedBugs: Int {
    if case .bugs(let total, _) = outcome { return max(0, total - bugs.count) }
    return 0
  }
}

/// The comment as a card, or nil for one that is not Verify's or that this
/// version cannot read, which then shows as the plain comment it is. Parse the
/// raw body: cleaning it for display drops the marker.
func parsePrVerifyMarker(_ body: String?) -> PrVerifyPayload? {
  guard let body, let marker = prVerifyMarker(in: body) else { return nil }
  let text = body.replacingOccurrences(of: "\r\n", with: "\n")
  guard let finding = marker.finding else { return prVerifySummaryPayload(text, marker: marker) }
  return prVerifyFindingPayload(text, marker: marker, finding: finding)
}

/// `parsePrVerifyMarker` for a comment of the conversation, if the App wrote it.
func prVerifyPayload(_ entry: PrDigestEntry) -> PrVerifyPayload? {
  guard prIsVerifyAuthor(entry.author, accountIsBot: entry.authorIsBot),
        var payload = parsePrVerifyMarker(entry.body) else { return nil }
  payload.at = entry.at
  // A line comment says where it is only through its thread.
  if !payload.isSummary, !payload.bugs.isEmpty {
    payload.bugs[0].file = entry.path
    payload.bugs[0].line = entry.line
  }
  return payload
}

/// Gives a summary's bugs what their own line comments say: the finding's id,
/// the explanation, the script and its proof. A bug that was fixed and came back
/// has a thread for each time: this review's own comes first, then an open one,
/// then one on the same line, then the newest.
func prVerifyJoin(_ summary: PrVerifyPayload, findings: [(payload: PrVerifyPayload, isOpen: Bool)]) -> PrVerifyPayload {
  let newestFirst = findings.sorted { prDigestTime($0.payload.at ?? "") > prDigestTime($1.payload.at ?? "") }
  var joined = summary
  for index in joined.bugs.indices {
    let bug = joined.bugs[index]
    var best: (rank: Int, bug: PrVerifyBug)?
    for finding in newestFirst {
      guard let found = finding.payload.bugs.first, found.title == bug.title, found.file == bug.file else { continue }
      let rank = (finding.payload.marker.runId == summary.marker.runId ? 4 : 0) + (finding.isOpen ? 2 : 0) + (found.line == bug.line ? 1 : 0)
      if rank > best?.rank ?? -1 { best = (rank, found) }
    }
    guard let found = best?.bug else { continue }
    joined.bugs[index].ref = found.ref
    joined.bugs[index].explanation = found.explanation ?? bug.explanation
    joined.bugs[index].media = found.media.isEmpty ? bug.media : found.media
    joined.bugs[index].script = found.script
    joined.bugs[index].scriptNote = found.scriptNote
    joined.bugs[index].command = found.command
    joined.bugs[index].output = found.output
  }
  return joined
}

// MARK: - Reading the two comments

/// The line that says how a bug was checked (`tierLine`).
private func prVerifyTierLine(_ tier: PrVerifyTier) -> String {
  switch tier {
  case .proven: "**Proven.** A script failed on this pull request both times and passed without it both times."
  case .verifiedStatic: "**Confirmed by reading.** No script was run for this one."
  }
}

private func prVerifyFindingPayload(
  _ text: String,
  marker: PrVerifyMarker,
  finding: PrVerifyMarker.Finding
) -> PrVerifyPayload? {
  guard let heading = text.firstMatch(of: #/\n\n\*\*(?:Critical|High|Medium): ([^\n]+)\*\*(?=\n|$)/#),
        let parts = prVerifySplit(text[heading.range.upperBound...], tier: finding.tier) else { return nil }
  // The folds in the order they are written, each read past the one before it:
  // a script can hold text that looks like the fold of its output.
  var rest = parts.proof
  var script: (code: String, rest: Substring)?
  var command: (code: String, rest: Substring)?
  var note: String?
  if let fold = prVerifyFold(rest, "Script that shows it") {
    script = prVerifyFence(fold)
    command = script.flatMap { prVerifyFence($0.rest) }
    if script == nil { note = fold.range(of: "\n\n</details>").map { prVerifyPlainText(fold[..<$0.lowerBound]) } }
    rest = command?.rest ?? script?.rest ?? fold
  }
  let bug = PrVerifyBug(
    id: finding.id,
    ref: PrVerifyFindingRef(runId: marker.runId, findingId: finding.id),
    severity: finding.severity,
    tier: finding.tier,
    title: prVerifyPlainText(heading.1),
    explanation: prVerifyProse(parts.explanation),
    media: prVerifyMedia(parts.proof),
    script: script?.code,
    scriptNote: note,
    command: command?.code,
    output: prVerifyFold(rest, "Output with this pull request").flatMap(prVerifyFence)?.code
  )
  return PrVerifyPayload(
    marker: marker,
    outcome: .bugs(total: 1, proven: finding.tier == .proven ? 1 : 0),
    verdict: "",
    bugs: [bug]
  )
}

private func prVerifySummaryPayload(_ text: String, marker: PrVerifyMarker) -> PrVerifyPayload? {
  guard let line = text.firstMatch(of: #/\n\n([^\n]+) Reviewed `[0-9a-f]{7}`\.(?=\n|$)/#) else { return nil }
  let verdict = String(line.1)
  let outcome: PrVerifyOutcome
  // Only the exact sentence of a clean review may say "Clean".
  if verdict.hasPrefix("The review did not finish") || verdict.hasPrefix("Found no bugs, but") {
    outcome = .incomplete
  } else if verdict.hasPrefix("Found no bugs.") {
    outcome = .clean
  } else if let count = verdict.prefixMatch(of: #/Found (\d{1,6}) bugs?(?:, (\d{1,6}) proven by running the code)?\./#),
            let total = Int(count.1), total > 0 {
    outcome = .bugs(total: total, proven: count.2.flatMap { Int($0) } ?? 0)
  } else {
    return nil
  }

  let row = #/\| (Critical|High|Medium) \| ([^\n]+?) \| \[([^\n]+)\]\((https://github\.com/[^\s()]+)\) \| (Proven|Confirmed by reading) \|/#
  // All verified sections precede the first `<details>` fold, so script/output text can never forge a section.
  let beforeDetails = text[..<(text.range(of: "\n\n<details>")?.lowerBound ?? text.endIndex)]
  let notOnChangedLineRange = beforeDetails.range(of: "\n\n### Not on a changed line\n\n")
  let beforeNotOnChangedLine = beforeDetails[..<(notOnChangedLineRange?.lowerBound ?? beforeDetails.endIndex)]
  let visualSection: Substring? = beforeNotOnChangedLine.range(of: "\n\n### Visual proof\n\n").map { range in
    let after = beforeNotOnChangedLine[range.upperBound...]
    let end = after.range(of: "\n\n### ")?.lowerBound ?? after.endIndex
    return after[..<end]
  }
  let written = notOnChangedLineRange.map { beforeDetails[$0.upperBound...] }
  var bugs: [PrVerifyBug] = []
  var blocks: [String] = []
  var visualBlocks: [String] = []
  for line in text[line.range.upperBound...].split(separator: "\n") {
    if line.hasPrefix("### ") { break }
    guard let match = line.wholeMatch(of: row), let severity = PrVerifySeverity(rawValue: match.1.lowercased()) else { continue }
    let tier: PrVerifyTier = match.5 == "Proven" ? .proven : .verifiedStatic
    let heading = match.2.replacingOccurrences(of: #"\|"#, with: "|")
    let place = prVerifyPlainText(match.3.replacing(#/\\([\[\]|])/#) { $0.1 })
    let location = place.wholeMatch(of: #/(.+):(\d{1,9})/#)
    let bug = PrVerifyBug(
      id: "\(marker.runId):\(bugs.count)",
      severity: severity,
      tier: tier,
      title: prVerifyPlainText(heading),
      file: location.map { String($0.1) } ?? place,
      line: location.flatMap { Int($0.2) }
    )
    bugs.append(bug)
    blocks.append("#### \(heading)\n\n[\(match.3)](\(match.4))\n")
    visualBlocks.append("**\(heading)** ([\(match.3)](\(match.4)))\n")
  }
  // A list this version cannot read whole shows as the plain comment, which has it all.
  if case .bugs(let total, _) = outcome, bugs.count != min(total, 25) { return nil }
  // Visual proof for in-diff findings may be embedded right below the table.
  if let visualSection {
    for index in bugs.indices {
      guard let start = visualSection.range(of: visualBlocks[index]) else { continue }
      let media = prVerifyMedia(visualSection[start.upperBound...])
      if !media.isEmpty { bugs[index].media = media }
    }
  }
  // A bug that is on no changed line is written out below the table, up to the
  // next one, which the table may have had no room for. No explanation can hold
  // such a heading: its brackets are entities.
  if let written {
    for index in bugs.indices {
      guard let start = written.range(of: blocks[index]) else { continue }
      let rest = written[written.index(before: start.upperBound)...]
      let next = rest.firstRange(of: #/\n\n#### [^\n]+\n\n\[[^\n]+\]\(https://github\.com/[^\s()]+\)\n/#)
      guard let parts = prVerifySplit(rest[..<(next?.lowerBound ?? rest.endIndex)], tier: bugs[index].tier) else { return nil }
      bugs[index].explanation = prVerifyProse(parts.explanation)
      bugs[index].media = prVerifyMedia(parts.proof)
    }
  }
  return PrVerifyPayload(marker: marker, outcome: outcome, verdict: verdict, bugs: bugs)
}

/// What stands before the line that says how the bug was checked, and after it.
/// An explanation can quote that line, so it is the last one before the first
/// fold, which no explanation can open.
private func prVerifySplit(_ text: Substring, tier: PrVerifyTier) -> (explanation: Substring, proof: Substring)? {
  let folds = text.range(of: "\n\n<details>")?.lowerBound ?? text.endIndex
  guard let line = text[..<folds].range(of: "\n\n\(prVerifyTierLine(tier))", options: .backwards) else { return nil }
  return (text[..<line.lowerBound], text[line.upperBound...])
}

/// The pictures and recordings that directly follow.
private func prVerifyMedia(_ text: Substring) -> [PrDescriptionMedia] {
  var media: [PrDescriptionMedia] = []
  for line in text.split(separator: "\n") {
    guard let match = line.wholeMatch(of: #/(!?)\[([^\]]*)\]\((https://[^\s()<>"'\\]+)\)/#),
          let url = URL(string: String(match.3)),
          // The comment's last line is the link to the run.
          ADEDeepLinkURLParsing.verifyRunId(fromLink: String(match.3)) == nil else { break }
    media.append(PrDescriptionMedia(kind: match.1.isEmpty ? .video : .image, url: url, label: prVerifyPlainText(match.2)))
  }
  return media
}

/// The text from inside the next `<details>` on, when it is the one named.
private func prVerifyFold(_ text: Substring, _ summary: String) -> Substring? {
  guard let fold = text.range(of: "<details><summary>") else { return nil }
  let named = "\(summary)</summary>\n\n"
  return text[fold.upperBound...].hasPrefix(named) ? text[fold.upperBound...].dropFirst(named.count) : nil
}

/// The code block the text starts with (after "Run it with:", for a command),
/// and what follows it. Its fence is longer than any run of backticks inside,
/// so a script that holds ``` or `</details>` stays whole. A fold that holds a
/// sentence instead of a block has none.
private func prVerifyFence(_ text: Substring) -> (code: String, rest: Substring)? {
  guard let open = text.prefixMatch(of: #/(?:\n\nRun it with:\n\n)?(`{3,})\n/#),
        let close = text[open.range.upperBound...].range(of: "\n\(open.1)") else { return nil }
  return (String(text[open.range.upperBound..<close.lowerBound]), text[close.upperBound...])
}

// MARK: - Text

/// `safeProse` undone for a place that shows no Markdown: its entities, its
/// `<code>` and the zero-width spaces that keep a mention from linking.
private func prVerifyPlainText<Text: StringProtocol>(_ text: Text) -> String {
  prPlainEntities(String(text).replacing(#/</?code>/#, with: ""))
    .trimmingCharacters(in: .whitespacesAndNewlines)
}

/// A comment's entities as the characters they stand for, for plain text (desktop `plainEntities`).
/// Markdown is taken out before this, never after: an entity is there so that its character is text.
func prPlainEntities(_ text: String) -> String {
  text
    .replacing(#/(?i)&(?:#(\d{1,6})|(amp|lt|gt|quot|nbsp));/#) { match -> String in
      if let code = match.1 {
        return UInt32(code).flatMap { $0 == 0 ? nil : UnicodeScalar($0) }.map { String(Character($0)) } ?? ""
      }
      switch match.2?.lowercased() {
      case "amp": return "&"
      case "lt": return "<"
      case "gt": return ">"
      case "quot": return "\""
      default: return " "
      }
    }
    .replacing("\u{200B}", with: "")
}

/// An explanation as styled text. It is parsed once, as GitHub does, so an
/// entity stays the character it stands for and never becomes Markdown. What
/// could still act (a link, a picture) is text here too.
private func prVerifyProse(_ text: Substring) -> AttributedString? {
  let source = text.trimmingCharacters(in: .whitespacesAndNewlines).replacing("\u{200B}", with: "")
  guard !source.isEmpty else { return nil }
  guard let parsed = try? AttributedString(
    markdown: source,
    options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible)
  ) else { return AttributedString(prVerifyPlainText(source)) }
  var prose = AttributedString()
  var inCode = false
  for run in parsed.runs {
    let piece = String(parsed[run.range].characters)
    var intent = run.inlinePresentationIntent ?? []
    if intent.contains(.inlineHTML) {
      if piece == "<code>" { inCode = true; continue }
      if piece == "</code>" { inCode = false; continue }
    }
    if inCode { intent.insert(.code) }
    var styled = AttributedString(piece)
    if !intent.isEmpty { styled.inlinePresentationIntent = intent }
    prose.append(styled)
  }
  return prose
}

// MARK: - The run and its check

/// Media URLs Verify cards load inline: GitHub's own media hosts plus DAEX's hosted
/// `/pr-proof/<32-hex>.<ext>` objects served from the account directory's R2 bucket.
func prIsVerifyProofMediaURL(_ raw: String) -> Bool {
  if prIsGitHubMediaURL(raw) { return true }
  guard let url = URL(string: raw),
        url.scheme?.lowercased() == "https",
        url.user == nil, url.password == nil, url.port == nil,
        url.query == nil, url.fragment == nil,
        let host = url.host?.lowercased(),
        url.path.wholeMatch(of: #//pr-proof/[0-9a-f]{32}\.(?:png|jpg|webp|gif|mp4|webm|mov)/#) != nil else {
    return false
  }
  var hosts: Set<String> = [
    "account.ade-app.dev",
    "account.daex.dev",
    "ade-account-directory-production.arulsharma1028.workers.dev",
    "ade-account-directory.arulsharma1028.workers.dev",
    "api.daex.dev",
    "api.ade-app.dev",
  ]
  if let own = AccountConfig.directoryBaseURL?.host?.lowercased() { hosts.insert(own) }
  return hosts.contains(host)
}

/// The web link to a review (`verifyDeeplink`), made from the marker's id and
/// never read from the comment.
func prVerifyRunURL(_ runId: String) -> URL? {
  guard ADEDeepLinkURLParsing.isVerifyId(runId) else { return nil }
  return URL(string: "https://\(ADEDeepLinkURLParsing.canonicalWebHost)/open?type=verify&run=\(runId)")
}

/// The review a check is about (`VERIFY_CHECK_NAME` and its details link), or nil.
/// Any workflow can use the name, so the App must have made it, where the host
/// says who did.
func prVerifyRunId(of check: PrCheck) -> String? {
  guard check.name == "\(Brand.name) Verify",
        check.appSlug.map({ Brand.githubAppSlugs.contains($0.lowercased()) }) ?? true else { return nil }
  return ADEDeepLinkURLParsing.verifyRunId(fromLink: check.detailsUrl)
}

/// What the Checks tab shows of Verify.
enum PrVerifyCheckSection: Equatable {
  case summary(PrVerifyPayload)
  /// A check whose review left no summary: a clean one may post none, and one
  /// that failed keeps the last. An older summary must not speak for it.
  case check(PrCheck)

  var runId: String? {
    switch self {
    case .summary(let summary): summary.marker.runId
    case .check(let check): prVerifyRunId(of: check)
    }
  }
}

/// `headSha`: the commit the checks are for, nil where that is not known. A review
/// of an earlier one is left to the Overview.
func prVerifyCheckSection(checks: [PrCheck], summaries: [PrVerifyPayload], headSha: String?) -> PrVerifyCheckSection? {
  let head = headSha?.lowercased() ?? ""
  let current = summaries.filter { head.isEmpty || $0.marker.sha == head }
  // A queued check has not started: it is the newest.
  func started(_ check: PrCheck) -> String { check.startedAt ?? (check.status == "completed" ? "" : "~") }
  let newest = checks.filter { prVerifyRunId(of: $0) != nil }.max { started($0) < started($1) }
  // The App may post a review without the right to write checks. Then only the
  // commit says that the review is a current one.
  guard let newest else { return head.isEmpty ? nil : current.first.map(PrVerifyCheckSection.summary) }
  let runId = prVerifyRunId(of: newest)
  return current.first { $0.marker.runId == runId }.map(PrVerifyCheckSection.summary) ?? .check(newest)
}

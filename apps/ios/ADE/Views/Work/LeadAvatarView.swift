import SwiftUI

/// What a Lead avatar is doing. There is deliberately no `done` state: a
/// finished Lead rests in `idle` with a happy mood.
enum LeadAvatarVisualState: String, Equatable, Hashable, CaseIterable, Sendable {
  case idle
  case working
  case waiting
  case blocked
}

enum LeadAvatarMood: String, Equatable, Hashable, Sendable {
  case neutral
  case happy
}

struct LeadAvatarAppearance: Equatable, Hashable, Sendable {
  var state: LeadAvatarVisualState = .idle
  var mood: LeadAvatarMood = .neutral

  static let resting = LeadAvatarAppearance()
  static let working = LeadAvatarAppearance(state: .working)
}

/// What the avatar shows for what its Lead and crew do. Mirrors
/// `deriveLeadAvatarState` in `apps/desktop/src/renderer/components/leads/LeadAvatar.tsx`.
func deriveLeadAvatarAppearance(
  isLeadRunning: Bool,
  activeCrewCount: Int = 0,
  needsYou: Bool = false,
  hasFailed: Bool = false,
  isWaiting: Bool = false,
  isDone: Bool = false
) -> LeadAvatarAppearance {
  if needsYou || hasFailed { return LeadAvatarAppearance(state: .blocked) }
  if isLeadRunning || activeCrewCount > 0 { return .working }
  if isWaiting { return LeadAvatarAppearance(state: .waiting) }
  if isDone { return LeadAvatarAppearance(state: .idle, mood: .happy) }
  return .resting
}

/// Urgency of a Lead and its crew, matching desktop `summarizeLeadCrew`
/// precedence (`needsYou > running > failed`): an active crew or actionable
/// prompt outranks an older failed child.
enum WorkLeadUrgency: Equatable, Hashable, Sendable {
  case none
  case failed
  case needsYou
}

/// Consolidated Lead avatar appearance and urgency derived once from one clock
/// and one canonical state read, mirroring desktop `summarizeLeadCrew`.
struct WorkLeadStatus: Equatable, Hashable, Sendable {
  let appearance: LeadAvatarAppearance
  let urgency: WorkLeadUrgency
  /// True whenever the Lead or an unresolved child has a genuine red failure,
  /// even alongside active work, so badges can stay tinted without hiding work.
  let hasUnresolvedFailure: Bool

  init(
    appearance: LeadAvatarAppearance,
    urgency: WorkLeadUrgency,
    hasUnresolvedFailure: Bool = false
  ) {
    self.appearance = appearance
    self.urgency = urgency
    self.hasUnresolvedFailure = hasUnresolvedFailure
  }

  static let resting = WorkLeadStatus(appearance: .resting, urgency: .none)
}

/// Derives both avatar appearance and urgency for a Lead and its crew in one
/// pass. Applies Lead precedence (`needsYou > running > failed`) from
/// `crew.needsYouCount` and `crew.runningCount` while ignoring historical child
/// failures superseded by a later clean Lead completion and keeping genuine
/// unresolved failures surfaced via `hasUnresolvedFailure` even beside work.
func workLeadStatus(
  session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  crew: WorkNestedSubagentMark? = nil,
  now: Date = Date()
) -> WorkLeadStatus {
  let canonical = workCanonicalSessionState(session: session, summary: summary, now: now)
  let phase = canonical.phase
  // A Lead that only watches a pull request counts as `running` too.
  let isLeadRunning = (phase == .running || phase == .starting) && !canonical.restingOnPrWatch
  let interrupted = session.lastTurnInterrupted == true || summary?.lastTurnInterrupted == true
  let neverPrompted = session.awaitingFirstPrompt == true
    || workChatAwaitingFirstPrompt(session: session, summary: summary)
  let activeCrewCount = crew?.runningCount ?? 0
  let atWork = isLeadRunning || activeCrewCount > 0
  let needsYou = phase == .needsYou || (crew?.needsYouCount ?? 0) > 0
  let leadOwnFailed = phase == .failed && !interrupted
  // Clean recovery timestamp: while a Lead turn is still running, never treat
  // its in-progress `lastActivityAt` as a clean completion — only `idleSinceAt`.
  let leadCleanRecoveryAt: Date? = {
    guard !leadOwnFailed && !interrupted else { return nil }
    let idleAt = workParsedDate(summary?.idleSinceAt ?? session.chatIdleSinceAt)
    if isLeadRunning { return idleAt }
    let activityAt = workParsedDate(summary?.lastActivityAt ?? session.lastActivityAt)
    if let idleAt, let activityAt { return max(idleAt, activityAt) }
    return idleAt ?? activityAt
  }()
  let childFailedSuperseded: Bool = {
    guard let recovery = leadCleanRecoveryAt, let childFail = crew?.latestFailedAt else { return false }
    return recovery > childFail
  }()
  let unresolvedChildFailed = crew?.status == .failed && !childFailedSuperseded
  let hasUnresolvedFailure = leadOwnFailed || unresolvedChildFailed
  let hasFailed = hasUnresolvedFailure && !needsYou && !atWork
  let isWaiting = !atWork && !needsYou && !hasFailed && (
    canonical.restingOnPrWatch
      // A thread that only waits is not at work, and the Lead waits for it.
      || (crew?.status == .running && activeCrewCount == 0)
      || workScheduledWakeIsPending(workEffectiveNextWakeAt(session: session, summary: summary), now: now)
  )
  let appearance = deriveLeadAvatarAppearance(
    isLeadRunning: isLeadRunning,
    activeCrewCount: activeCrewCount,
    needsYou: needsYou,
    hasFailed: hasFailed,
    isWaiting: isWaiting,
    isDone: !atWork && !needsYou && !hasFailed && !isWaiting
      && (phase == .ready || phase == .idle) && !interrupted && !neverPrompted
  )
  let urgency: WorkLeadUrgency
  if needsYou {
    urgency = .needsYou
  } else if hasFailed {
    urgency = .failed
  } else {
    urgency = .none
  }
  return WorkLeadStatus(
    appearance: appearance,
    urgency: urgency,
    hasUnresolvedFailure: hasUnresolvedFailure && !needsYou
  )
}

// MARK: - What a Lead at rest says

/// A Lead's status line while no turn of it runs: what it waits for, else its
/// own whole note, told as the past, as what it said can be over by now.
/// `asleep`: its computer sleeps. Mirrors desktop `leadLineAtRest`.
func workLeadLineAtRest(restLine: String?, statusNote: String?, asleep: Bool = false) -> String? {
  if let line = nonEmptyTrimmed(restLine) { return line }
  return nonEmptyTrimmed(statusNote).map { "\(asleep ? "Asleep. " : "")Last note: \($0)" }
}

/// What a chat at rest waits for on its own: a pull request it watches or its
/// next scheduled check (with purpose and local time when known).
/// Mirrors desktop `deriveLeadPassiveWait` / `formatScheduledWakeLabel`.
func workSessionWaitsLine(
  session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  now: Date
) -> String? {
  if let watch = summary?.activePrWatch {
    if watch.count > 1 { return "Watching \(watch.count) PRs" }
    return watch.githubPrNumber.map { "Watching PR #\($0)" } ?? "Watching pull request"
  }
  let rawNextWakeAt = workEffectiveNextWakeAt(session: session, summary: summary)
  guard workScheduledWakeIsPending(rawNextWakeAt, now: now),
        let wakeAt = workParsedDate(rawNextWakeAt) else { return nil }
  let activeSchedule = summary?.scheduledWork?.first(where: { $0.status == "scheduled" && $0.paused != true })
  let purpose = workNormalizeWakePurpose(summary?.nextWakePurpose)
    ?? workNormalizeWakePurpose(session.nextWakePurpose)
    ?? workNormalizeWakePurpose(activeSchedule?.reason)
    ?? workNormalizeWakePurpose(activeSchedule?.title)
  let timeText = wakeAt > now ? workLeadClockTime(wakeAt, now: now) : nil
  let atClause = timeText.map { $0.hasPrefix("tomorrow ") ? $0 : "at \($0)" }
  if let purpose, let atClause { return "\(purpose) \(atClause)" }
  if let purpose { return purpose }
  if let atClause { return "Next check \(atClause)" }
  return workNextCheckWaitsLine
}

private func workNormalizeWakePurpose(_ raw: String?) -> String? {
  guard let trimmed = nonEmptyTrimmed(raw) else { return nil }
  let collapsed = trimmed.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
    .trimmingCharacters(in: CharacterSet(charactersIn: ".… "))
  guard !collapsed.isEmpty else { return nil }
  let generic: Set<String> = ["scheduled wake", "scheduled check", "scheduled work", "wake", "wake-up", "wakeup", "check", "check again", "timer", "cron", "loop"]
  if generic.contains(collapsed.lowercased()) { return nil }
  return collapsed.count <= 56 ? collapsed : String(collapsed.prefix(55)) + "…"
}

private func workLeadClockTime(_ target: Date, now: Date) -> String {
  let calendar = Calendar.current
  let time = target.formatted(date: .omitted, time: .shortened)
  if calendar.isDate(target, inSameDayAs: now) { return time }
  if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now),
     calendar.isDate(target, inSameDayAs: tomorrow) {
    return "tomorrow at \(time)"
  }
  return "\(target.formatted(.dateTime.weekday(.abbreviated))) \(time)"
}

let workNextCheckWaitsLine = "Waiting for next check"

/// The status line of a Lead's row or tile: its own note while its turn runs,
/// else the line at rest.
func workLeadRowLine(
  session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  now: Date = Date()
) -> String? {
  if let saved = session.savedLeadLine { return saved }
  let canonical = workCanonicalSessionState(session: session, summary: summary, now: now)
  if canonical.phase == .running || canonical.phase == .starting, !canonical.restingOnPrWatch { return nonEmptyTrimmed(session.statusNote) }
  return workLeadLineAtRest(
    restLine: workSessionWaitsLine(session: session, summary: summary, now: now),
    statusNote: session.statusNote
  )
}

/// The appearance of a Lead's row or shelf tile. The crew's own trouble shows on
/// the Lead, because the Lead is where the person looks.
func leadAvatarAppearance(
  session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  crew: WorkNestedSubagentMark? = nil,
  now: Date = Date()
) -> LeadAvatarAppearance {
  workLeadStatus(session: session, summary: summary, crew: crew, now: now).appearance
}

func workLeadUrgency(
  session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  crew: WorkNestedSubagentMark? = nil,
  now: Date = Date()
) -> WorkLeadUrgency {
  workLeadStatus(session: session, summary: summary, crew: crew, now: now).urgency
}

/// Native SwiftUI `Canvas` renderer for Lead `open-bot-avatar` identities (zero `WKWebView`).
///
/// Renders:
/// - Clipped body path from `SvgPathParser` with depth shadow and material finish (`flat`, `fluffy`, `glass`)
/// - Expressive eyes positioned at `eyes.x`, `eyes.y`, `eyes.spacing`, `eyes.scale` with state variations
/// - Motion only while working or generating; every resting state is a still frame
/// - One arc circling the avatar only while `lead.avatar.generating == true`; working is the pose alone
/// - Respects `@Environment(\.accessibilityReduceMotion)` and keeps `size <= 24` completely static.
struct LeadAvatarView: View, Equatable {
  let lead: SessionLeadConfig?
  var seed: String = "lead"
  var appearance: LeadAvatarAppearance = .resting
  var size: CGFloat = 44
  var animated: Bool = true
  var label: String? = nil

  static let stillMaxSize: CGFloat = 24
  /// One breath of an avatar being made.
  private static let breathSeconds = 2.8
  /// How far the avatar draws in to leave room for its ring.
  private static let ringedScale: CGFloat = 0.8

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.colorScheme) private var colorScheme
  @State private var onScreen = false

  static func == (lhs: LeadAvatarView, rhs: LeadAvatarView) -> Bool {
    lhs.lead == rhs.lead
      && lhs.seed == rhs.seed
      && lhs.appearance == rhs.appearance
      && lhs.size == rhs.size
      && lhs.animated == rhs.animated
      && lhs.label == rhs.label
  }

  private var isGenerating: Bool {
    lead?.avatar.generating == true
  }

  private var shouldAnimate: Bool {
    guard animated, size > Self.stillMaxSize, !reduceMotion else { return false }
    return isGenerating || appearance.state == .working
  }

  private var frameInterval: Double {
    ProcessInfo.processInfo.isLowPowerModeEnabled ? (1.0 / 15.0) : (1.0 / 30.0)
  }

  var body: some View {
    let spec = resolveLeadAvatarSpec(lead, seed: seed)
    let bodyHex = lead?.avatar.color ?? defaultLeadColorPreset(seed: seed).hex
    let eyeHex = lead?.avatar.eyeColor ?? defaultLeadAvatarEyeColor
    let material = lead?.avatar.material ?? .defaultMaterial
    let generating = isGenerating
    let paused = !onScreen || scenePhase != .active
    let settle: Animation? = reduceMotion || size <= Self.stillMaxSize ? nil : .easeInOut(duration: 0.3)

    Group {
      if shouldAnimate {
        TimelineView(.animation(minimumInterval: frameInterval, paused: paused)) { context in
          avatarCanvas(
            spec: spec,
            bodyHex: bodyHex,
            eyeHex: eyeHex,
            material: material,
            generating: generating,
            time: context.date.timeIntervalSinceReferenceDate
          )
          .modifier(LeadAvatarBreath(
            wave: generating
              ? sin(context.date.timeIntervalSinceReferenceDate / Self.breathSeconds * 2 * .pi)
              : nil
          ))
        }
      } else {
        avatarCanvas(
          spec: spec,
          bodyHex: bodyHex,
          eyeHex: eyeHex,
          material: material,
          generating: generating,
          time: nil
        )
      }
    }
    .animation(settle) { $0.scaleEffect(generating ? Self.ringedScale : 1) }
    .overlay {
      ZStack {
        if generating {
          LeadAvatarOrbit(
            color: leadSwiftUIColor(hex: bodyHex),
            size: size,
            spins: shouldAnimate,
            paused: paused
          )
          .transition(.opacity)
        }
      }
      .animation(settle, value: generating)
    }
    .frame(width: size, height: size)
    .onAppear { onScreen = true }
    .onDisappear { onScreen = false }
    .accessibilityElement()
    .accessibilityLabel(label ?? "")
    .accessibilityHidden(label == nil)
    .accessibilityAddTraits(.isImage)
  }

  private func avatarCanvas(
    spec: LeadAvatarSpec,
    bodyHex: String,
    eyeHex: String,
    material: LeadAvatarMaterial,
    generating: Bool,
    time: Double?
  ) -> some View {
    let bodyPath = SvgPathParser.parse(spec.body.path)
    let bodyColor = leadSwiftUIColor(hex: bodyHex)
    let eyeColor = leadSwiftUIColor(hex: eyeHex)
    let shadowTint = Color.black.opacity(colorScheme == .dark ? 0.34 : 0.16)
    let showsShadow = size >= 34
    let shown = generating ? LeadAvatarAppearance.resting : appearance
    let darkScheme = colorScheme == .dark

    return Canvas { context, canvasSize in
      let margin: CGFloat = 6
      let scale = min(canvasSize.width, canvasSize.height) / (100 + 2 * margin)
      let offsetX = (canvasSize.width - (100 + 2 * margin) * scale) / 2
      let offsetY = (canvasSize.height - (100 + 2 * margin) * scale) / 2
      let unit = CGAffineTransform(translationX: margin, y: margin)
        .concatenating(CGAffineTransform(scaleX: scale, y: scale))
        .concatenating(CGAffineTransform(translationX: offsetX, y: offsetY))

      // Subtle motion pose in 0...100 space.
      var bodyDY: CGFloat = 0
      var gaze = CGSize.zero
      if let time, shown.state == .working {
        bodyDY = CGFloat(sin(time * 2.2)) * 1.3
        gaze = leadWorkingGaze(at: time)
      }

      if showsShadow {
        var shadowContext = context
        shadowContext.transform = unit
        let shadowScale: CGFloat = 1.0 - (bodyDY < 0 ? min(0.18, abs(bodyDY) * 0.04) : 0)
        let shadowRect = CGRect(
          x: 50 - 24 * shadowScale,
          y: 89.5,
          width: 48 * shadowScale,
          height: 5.5
        )
        shadowContext.fill(Path(ellipseIn: shadowRect), with: .color(shadowTint))
      }

      var bodyContext = context
      // A Lead that waits on the person tilts its head at them, as on desktop.
      let tilt: CGFloat = shown.state == .blocked ? 6 * .pi / 180 : 0
      bodyContext.transform = CGAffineTransform(translationX: -50, y: -50)
        .concatenating(CGAffineTransform(rotationAngle: tilt))
        .concatenating(CGAffineTransform(translationX: 50, y: 50 + bodyDY))
        .concatenating(unit)

      // 1. Base fill & depth
      switch material {
      case .flat:
        bodyContext.fill(bodyPath, with: .color(bodyColor))
        bodyContext.drawLayer { layer in
          layer.clip(to: bodyPath)
          // Subtle bottom depth shade
          let shade = Gradient(colors: [Color.clear, Color.black.opacity(0.14)])
          layer.fill(
            Path(CGRect(x: 0, y: 0, width: 100, height: 100)),
            with: .linearGradient(shade, startPoint: CGPoint(x: 50, y: 55), endPoint: CGPoint(x: 50, y: 98))
          )
          // Crisp subtle top-left rim highlight
          let highlight = Gradient(colors: [Color.white.opacity(0.20), Color.clear])
          layer.fill(
            Path(CGRect(x: 0, y: 0, width: 100, height: 100)),
            with: .linearGradient(highlight, startPoint: CGPoint(x: 24, y: 8), endPoint: CGPoint(x: 68, y: 48))
          )
        }
        bodyContext.stroke(
          bodyPath,
          with: .color((darkScheme ? Color.white : Color.black).opacity(0.10)),
          style: StrokeStyle(lineWidth: 1.4, lineJoin: .round)
        )

      case .fluffy:
        // Soft pile past the silhouette: faint strokes that add up toward the body.
        for (width, opacity) in [(9.0, 0.07), (7.0, 0.10), (5.0, 0.15), (3.0, 0.24), (1.4, 0.4)] {
          bodyContext.stroke(
            bodyPath,
            with: .color(bodyColor.opacity(opacity)),
            style: StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)
          )
        }
        bodyContext.fill(bodyPath, with: .color(bodyColor))
        bodyContext.drawLayer { layer in
          layer.clip(to: bodyPath)
          let full = Path(CGRect(x: 0, y: 0, width: 100, height: 100))
          // Depth falls away from the light, so the body reads as a soft ball.
          layer.fill(
            full,
            with: .radialGradient(
              Gradient(stops: [
                .init(color: .clear, location: 0.45),
                .init(color: .black.opacity(0.07), location: 0.75),
                .init(color: .black.opacity(0.20), location: 1),
              ]),
              center: CGPoint(x: 42, y: 36),
              startRadius: 0,
              endRadius: 66
            )
          )
          // Plush highlight.
          layer.fill(
            full,
            with: .radialGradient(
              Gradient(stops: [
                .init(color: .white.opacity(0.34), location: 0),
                .init(color: .white.opacity(0.14), location: 0.45),
                .init(color: .clear, location: 1),
              ]),
              center: CGPoint(x: 36, y: 26),
              startRadius: 0,
              endRadius: 46
            )
          )
          // Light caught in the pile along the edge.
          for width in [3.0, 6.0, 9.0, 12.0] {
            layer.stroke(
              bodyPath,
              with: .color(.white.opacity(0.045)),
              style: StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)
            )
          }
        }

      case .glass:
        // Translucent frosted base
        bodyContext.fill(bodyPath, with: .color(bodyColor.opacity(0.76)))
        bodyContext.drawLayer { layer in
          layer.clip(to: bodyPath)
          let glassGrad = Gradient(colors: [
            Color.white.opacity(0.48),
            bodyColor.opacity(0.12),
            Color.black.opacity(0.22),
          ])
          layer.fill(
            Path(CGRect(x: 0, y: 0, width: 100, height: 100)),
            with: .linearGradient(
              glassGrad,
              startPoint: CGPoint(x: 18, y: 10),
              endPoint: CGPoint(x: 82, y: 92)
            )
          )
          // Specular gloss crescent at top-left
          let gloss = Path(ellipseIn: CGRect(x: 20, y: 15, width: 42, height: 22))
          layer.fill(
            gloss,
            with: .linearGradient(
              Gradient(colors: [Color.white.opacity(0.52), Color.white.opacity(0.04)]),
              startPoint: CGPoint(x: 32, y: 15),
              endPoint: CGPoint(x: 44, y: 37)
            )
          )
        }
        // Crisp glass specular rim
        bodyContext.stroke(
          bodyPath,
          with: .linearGradient(
            Gradient(colors: [Color.white.opacity(0.75), bodyColor.opacity(0.35), Color.white.opacity(0.30)]),
            startPoint: CGPoint(x: 15, y: 12),
            endPoint: CGPoint(x: 85, y: 88)
          ),
          style: StrokeStyle(lineWidth: 2.2, lineJoin: .round)
        )
      }

      // 2. Expressive eyes positioned per open-bot-avatar v1 contract
      drawFace(
        in: bodyContext,
        eyes: spec.eyes,
        eyeColor: eyeColor,
        appearance: shown,
        halfClosed: generating,
        gaze: gaze
      )
    }
  }

  private func drawFace(
    in context: GraphicsContext,
    eyes: LeadAvatarEyesSpec,
    eyeColor: Color,
    appearance: LeadAvatarAppearance,
    halfClosed: Bool,
    gaze: CGSize
  ) {
    let cx = CGFloat(eyes.x) + gaze.width
    let cy = CGFloat(eyes.y) + gaze.height
    let halfSpacing = CGFloat(eyes.spacing) / 2
    let s = CGFloat(eyes.scale)
    let radius: CGFloat = 4.6 * s
    let centers = [CGPoint(x: cx - halfSpacing, y: cy), CGPoint(x: cx + halfSpacing, y: cy)]

    func drawEyes(rx: CGFloat, ry: CGFloat, glint: Bool) {
      for center in centers {
        let rect = CGRect(x: center.x - rx, y: center.y - ry, width: rx * 2, height: ry * 2)
        context.fill(Path(roundedRect: rect, cornerRadius: min(rx, ry)), with: .color(eyeColor))
        guard glint else { continue }
        let glintRadius = max(1.1, radius * 0.30)
        let glintRect = CGRect(
          x: center.x - rx * 0.35 - glintRadius * 0.5,
          y: center.y - ry * 0.42 - glintRadius * 0.5,
          width: glintRadius * 2,
          height: glintRadius * 2
        )
        context.fill(Path(ellipseIn: glintRect), with: .color(.white.opacity(0.82)))
      }
    }

    if halfClosed {
      drawEyes(rx: radius, ry: radius * 0.55, glint: false)
      return
    }

    switch appearance.state {
    case .blocked:
      // Wide eyes on the person; the badge says what is wrong.
      drawEyes(rx: radius * 1.05, ry: radius * 1.12, glint: true)

    case .working:
      drawEyes(rx: radius, ry: radius * 0.86, glint: true)

    case .waiting:
      drawEyes(rx: radius * 1.15, ry: max(1, radius * 0.26), glint: false)

    case .idle where appearance.mood == .happy:
      // `^ ^`
      let w = radius * 1.15
      let h = radius * 0.85
      for center in centers {
        var arc = Path()
        arc.move(to: CGPoint(x: center.x - w, y: center.y + h * 0.35))
        arc.addQuadCurve(
          to: CGPoint(x: center.x + w, y: center.y + h * 0.35),
          control: CGPoint(x: center.x, y: center.y - h * 1.15)
        )
        context.stroke(
          arc,
          with: .color(eyeColor),
          style: StrokeStyle(lineWidth: max(2.1, 2.7 * s), lineCap: .round, lineJoin: .round)
        )
      }

    case .idle:
      drawEyes(rx: radius, ry: radius * 1.05, glint: true)
    }
  }
}

/// An arc that turns at one constant speed around the avatar. Only its rotation
/// changes from frame to frame. A ring that does not spin is a still, glowing circle.
private struct LeadAvatarOrbit: View {
  let color: Color
  let size: CGFloat
  let spins: Bool
  let paused: Bool

  private static let secondsPerTurn = 1.4
  /// The part of the circle the arc covers.
  private static let arcLength: CGFloat = 0.7

  private var lineWidth: CGFloat { max(1.5, size * 0.036) }

  var body: some View {
    Group {
      if spins {
        let interval: Double? = ProcessInfo.processInfo.isLowPowerModeEnabled ? 1.0 / 30.0 : nil
        TimelineView(.animation(minimumInterval: interval, paused: paused)) { context in
          let turn = (context.date.timeIntervalSinceReferenceDate / Self.secondsPerTurn)
            .truncatingRemainder(dividingBy: 1)
          arc.rotationEffect(.degrees(turn * 360))
        }
        .background { Circle().stroke(color.opacity(0.18), lineWidth: lineWidth) }
      } else {
        Circle()
          .stroke(color.opacity(0.7), lineWidth: lineWidth)
          .shadow(color: color.opacity(0.6), radius: lineWidth)
      }
    }
    .padding(lineWidth / 2)
    .allowsHitTesting(false)
  }

  private var arc: some View {
    // The arc starts a little way in, so its round tail lies where the color is
    // still clear and never shows as a dot.
    let start: CGFloat = 0.04
    let end = start + Self.arcLength
    return Circle()
      .trim(from: start, to: end)
      .stroke(
        AngularGradient(
          stops: [
            .init(color: color.opacity(0), location: 0),
            .init(color: color.opacity(0), location: start),
            .init(color: color, location: end),
            .init(color: color, location: 1),
          ],
          center: .center
        ),
        style: StrokeStyle(lineWidth: lineWidth, lineCap: .round)
      )
  }
}

/// The slow breath of an avatar being made. `wave` runs from -1 to 1; nil holds still.
private struct LeadAvatarBreath: ViewModifier {
  let wave: Double?

  func body(content: Content) -> some View {
    content
      .scaleEffect(1 + 0.025 * (wave ?? 0))
      .opacity(wave.map { 0.9 + 0.1 * $0 } ?? 1)
  }
}

/// Focused eyes: each glance snaps to a point, then holds there.
private func leadWorkingGaze(at time: Double) -> CGSize {
  let glances = [
    CGSize(width: -3.2, height: 0.4),
    CGSize(width: 2.8, height: 0.2),
    CGSize(width: 3.2, height: 1.6),
    CGSize(width: -2.4, height: 1.5),
    CGSize(width: 0.4, height: -0.8),
  ]
  let hold = 1.15
  let move = 0.24
  let step = time / hold
  let index = Int(step.rounded(.down)) % glances.count
  let from = glances[(index + glances.count - 1) % glances.count]
  let to = glances[index]
  let progress = min(1, (step - step.rounded(.down)) * hold / move)
  let eased = CGFloat(progress * progress * (3 - 2 * progress))
  return CGSize(
    width: from.width + (to.width - from.width) * eased,
    height: from.height + (to.height - from.height) * eased
  )
}

// MARK: - Color Helpers

func leadSwiftUIColor(hex: String) -> Color {
  let (r, g, b) = leadRGBComponents(hex)
  return Color(red: r, green: g, blue: b)
}

private func leadRGBComponents(_ hex: String) -> (Double, Double, Double) {
  let normalized = normalizeLeadHexColor(hex)
  let raw = String(normalized.dropFirst())
  let expanded: String
  if raw.count == 3 {
    expanded = raw.map { "\($0)\($0)" }.joined()
  } else {
    expanded = raw
  }
  let value = Int(expanded, radix: 16) ?? 0xff6a1a
  return (
    Double((value >> 16) & 0xff) / 255.0,
    Double((value >> 8) & 0xff) / 255.0,
    Double(value & 0xff) / 255.0
  )
}

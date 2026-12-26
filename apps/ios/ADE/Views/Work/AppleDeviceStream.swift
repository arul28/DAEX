import AVFoundation
import Foundation
import SwiftUI
import UIKit

// MARK: - Wire models

/// Everything the host knows about one lane's Apple device, as published by the
/// `apple.status` sync command.
///
/// Every field is optional. This type is decoded from a host that ships on its
/// own cadence, so a phone that hard-required any of it would blank the card on
/// the first field the Mac renames. What the phone actually needs is small:
/// which device, which app, who owns it, and whether it is recording.
struct AppleDeviceStatus: Codable, Equatable {
  var laneId: String?
  /// Why there is no device. Always present on the wire (null when fine), and
  /// kept as a raw string so a sentence worded on a newer Mac is shown rather
  /// than failing to decode.
  var unavailable: String?
  var device: AppleDeviceStatusDevice?
  var app: AppleDeviceStatusApp?
  /// Always present on the wire, even with nothing running. Optional here only
  /// so a host mid-rollout that omits it decodes instead of blanking the card.
  var stream: AppleDeviceStatusStream?
  var recording: AppleDeviceStatusRecording?
  var owner: AppleDeviceStatusOwner?
  /// The device this lane owns (created or attached), when it has one. `device`
  /// can be a booted simulator the host picked for a lane with none, so only a
  /// `device` whose udid matches this one is the lane's. Absent from older hosts.
  var laneDevice: AppleDeviceStatusLaneDevice?
  /// Active ephemeral Expo Metro preview tunnel on this lane (for 1-tap "Open on this iPhone").
  var expoPreview: AppleDeviceStatusExpoPreview?
  /// Latest AppDrop share link for this lane (for 1-tap "Open AppDrop / Install").
  var appDropShare: AppleDeviceStatusAppDropShare?
}

/// Printable, secret-free Expo preview availability from `apple.status`.
/// Actual preview URLs are fetched on demand via controller-only `apple.previewLink`.
struct AppleDeviceStatusExpoPreview: Codable, Equatable {
  /// The phone link is published.
  var active: Bool?
  /// A preview runs on the lane's computer, so the phone can ask for its link
  /// (`apple.sendPreviewToPhone`). Absent from older hosts.
  var running: Bool?
  /// The running preview, named back when the phone asks for it, so a
  /// restart in between is never published unasked.
  var previewId: String?
  var sdkMajor: Int?
  var projectName: String?
  var compatibleWithAppStoreExpoGo: Bool?
  var mismatchReason: String?
}

/// Printable, secret-free AppDrop availability from `apple.status`.
struct AppleDeviceStatusAppDropShare: Codable, Equatable {
  var available: Bool?
  var appName: String?
  var version: String?
  var updatedAt: String?
}

/// `apple.sendPreviewToPhone`: whether the lane's running preview is now on
/// this phone. Never carries the link; `apple.previewLink` returns that.
struct ApplePreviewSendResult: Codable, Equatable {
  var ready: Bool
  /// `not-running` | `needs-dev-build` | `unavailable` | `stopped`; nil when ready.
  var reason: String?
  /// The preview this answer is about.
  var previewId: String?
  /// One plain sentence for the person; nil when ready.
  var message: String?
  var projectName: String?
  var sdkMajor: Int?
  var compatibleWithAppStoreExpoGo: Bool?
}

/// Controller-only preview and install URLs returned by `apple.previewLink`.
struct ApplePreviewLinks: Codable, Equatable {
  var expUrl: String?
  var tunnelUrl: String?
  var shareUrl: String?
}

struct AppleDeviceStatusLaneDevice: Codable, Equatable {
  var udid: String?
}

struct AppleDeviceStatusDevice: Codable, Equatable {
  var udid: String?
  var name: String?
  /// Human-readable hardware model (`iPhone Duo`, `iPhone 18 Pro`) resolved from
  /// CoreSimulator's device type identifier; optional for older hosts.
  var modelName: String?
  /// `iphone` | `ipad` | `watch`. Raw so an unknown family degrades to a
  /// generic glyph instead of dropping the whole device.
  var family: String?
  var runtime: String?
  var origin: String?
  /// simctl's own device state, e.g. `Booted`.
  var state: String?
}

struct AppleDeviceStatusApp: Codable, Equatable {
  var bundleId: String?
  var name: String?
  var state: String?
}

struct AppleDeviceStatusStream: Codable, Equatable {
  var running: Bool?
  var codec: String?
  /// Device PIXELS. This is also the only geometry the phone gets — the status
  /// carries no separate screen size — so it is what the viewer sizes to.
  var width: Double?
  var height: Double?
  var bitrateKbps: Double?
  var fps: Double?
  /// The host's own last capture error. Shown verbatim: the Mac knows why its
  /// helper stopped and the phone does not.
  var lastError: String?
}

struct AppleDeviceStatusRecording: Codable, Equatable {
  var active: Bool?
  var id: String?
  var startedAt: String?
  var mode: String?
}

/// Who claimed the device.
///
/// `chatTitle` is resolved on the host, not here: the phone enters the tools
/// sheet with a laneId and no chat roster, so without it the ribbon could only
/// ever say "a chat in this lane". It is null whenever the chat has no title
/// yet, the lookup throws, or the runtime wired no chat service — never a
/// fabricated name — so the nameless sentence stays as the null branch rather
/// than being dropped.
struct AppleDeviceStatusOwner: Codable, Equatable {
  var chatSessionId: String?
  var chatTitle: String?
}

/// The answer to `apple.streamTicket`.
///
/// `url` is nullable and in practice always null: the command handler has no
/// view of which transport the requester dialed on, so it cannot honestly
/// build an absolute address. `path` is the real answer, resolved by the
/// client against its own connected endpoint. Single use, 60 s TTL, and
/// minting one starts or restarts capture at the remote bitrate cap — which is
/// why the geometry it carries is real rather than a guess.
struct AppleStreamTicket: Codable, Equatable {
  var url: String?
  var path: String?
  var token: String?
  var ticket: String?
  var codec: String?
  var width: Double?
  var height: Double?
  /// Device POINTS. With `width`/`height` this is the points-per-pixel ratio a
  /// touch on the picture needs to become a tap. Absent from older hosts,
  /// which leaves the viewer watch-only.
  var pointWidth: Double?
  var pointHeight: Double?
  /// The host takes a live finger (`apple.input` kind `touch`). Older hosts
  /// omit it, and the viewer sends whole taps and drags instead.
  var liveTouch: Bool?
  /// The host accepts a second contact on an existing live gesture.
  var multiTouch: Bool?
  /// Names this viewer to `apple.controlGrant`. Absent from older hosts.
  var viewerId: String?
  /// The host takes the finger and the hinge on the video socket itself, from
  /// a viewer that holds the control lease. Older hosts omit it, and the
  /// viewer sends `apple.input` and `setPosture` commands instead.
  var liveInput: Bool?
  var expiresAt: String?

  /// Frame size in pixels, when the host sent a real one.
  var pixelSize: CGSize? { Self.size(width, height) }

  /// Screen size in points, when the host sent one.
  var pointSize: CGSize? { Self.size(pointWidth, pointHeight) }

  private static func size(_ width: Double?, _ height: Double?) -> CGSize? {
    guard let width, let height, width > 0, height > 0 else { return nil }
    return CGSize(width: width, height: height)
  }
}

/// A foldable simulator's pose, as the relay's `{t:"posture"}` note says it:
/// the hinge, the panel that is on, and how its picture sits on the
/// framebuffer. Only a Duo's stream sends it; older hosts send none.
struct AppleStreamPosture: Equatable {
  var angle: Double?
  /// `cover` or `inner`.
  var screen: String?
  /// How the guest says the live panel's picture sits (`landscape-left`…).
  var displayOrientation: String?
  var tableMode: Bool?

  init(angle: Double? = nil, screen: String? = nil, displayOrientation: String? = nil, tableMode: Bool? = nil) {
    self.angle = angle
    self.screen = screen
    self.displayOrientation = displayOrientation
    self.tableMode = tableMode
  }

  init?(control object: [String: Any]) {
    guard object["t"] as? String == "posture" else { return nil }
    angle = (object["angle"] as? NSNumber)?.doubleValue
    screen = object["screen"] as? String
    displayOrientation = object["displayOrientation"] as? String
    tableMode = (object["tableMode"] as? NSNumber)?.boolValue
  }

  /// The live panel's picture runs wider than tall.
  var pictureIsWide: Bool? {
    guard let displayOrientation else { return nil }
    return displayOrientation.hasPrefix("landscape")
  }

  /// Human-readable Duo preset inferred from the active panel, angle, and Table Mode.
  var pose: String? {
    if tableMode == true { return "tent" }
    if screen == "cover" || (angle ?? 180) <= 15 { return "closed" }
    if let angle, angle < 155 {
      return pictureIsWide == false ? "laptop" : "book"
    }
    return "open"
  }
}

/// What the relay says about this viewer's link, about once a second.
///
/// Only sent to a viewer that acks (see `AppleStreamSocket`). Every field is
/// optional for the same reason as the status: a newer Mac may say more.
struct AppleStreamNetworkStats: Equatable {
  /// The last record's round trip, Mac to phone and back.
  var rttMs: Double?
  /// Frames the relay skipped to keep this viewer current.
  var skipped: Int?

  init?(control object: [String: Any]) {
    guard object["t"] as? String == "stats" else { return nil }
    rttMs = (object["rttMs"] as? NSNumber)?.doubleValue
    skipped = (object["skipped"] as? NSNumber)?.intValue
  }
}

// MARK: - Display helpers

/// Human label for a device family. Unknown families come from a newer Mac, so
/// they are shown verbatim rather than dropped.
func appleDeviceFamilyLabel(_ family: String?) -> String? {
  guard let family, !family.isEmpty else { return nil }
  switch family {
  case "iphone": return "iPhone"
  case "ipad": return "iPad"
  case "watch": return "Apple Watch"
  default: return family
  }
}

/// How a claim is named.
///
/// One function rather than a computed property on each of the two surfaces
/// that show it: the ribbon and the card must not drift on the null branch,
/// which is the branch that actually ships — a chat is titled asynchronously,
/// so an unnamed claim is the normal state for the first seconds of every one.
/// Returns nil only when there is no claim at all.
func appleDeviceOwnerLabel(_ owner: AppleDeviceStatusOwner?) -> String? {
  guard let owner, owner.chatSessionId?.isEmpty == false else { return nil }
  if let title = owner.chatTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
    return title
  }
  return "a chat in this lane"
}

/// Whether the device the status shows is the one this lane holds.
///
/// For a lane with no device the host reports any booted iPhone, so `device`
/// alone could be another lane's or the user's own simulator. Only a match
/// with `laneDevice` makes it this lane's to drive.
func appleStatusShowsLaneDevice(_ status: AppleDeviceStatus?) -> Bool {
  guard
    let shown = status?.device?.udid, !shown.isEmpty,
    let held = status?.laneDevice?.udid
  else { return false }
  return shown == held
}

func appleDeviceFamilySymbol(_ family: String?) -> String {
  switch family {
  case "ipad": return "ipad"
  case "watch": return "applewatch"
  default: return "iphone"
  }
}

/// The sentence shown when the host advertises no Apple support at all.
///
/// Worded as an instruction rather than a fact, unlike the Work tools absences:
/// here the phone knows exactly what is wrong (the Mac predates the feature)
/// and exactly what fixes it.
let appleDeviceHostUnsupportedMessage = "Update \(Brand.name) on your Mac to watch its simulator from here."

/// The sentence for a Mac whose ADE install has lost its simulator helper.
///
/// Not "update ADE": the Mac's ADE can be current and still be missing the
/// helper (a standalone brain that looks for it next to itself). What brings
/// it back is a reinstall or an update of ADE on that Mac.
let appleDeviceHelperMissingMessage =
  "The simulator helper is missing on your Mac. Reinstall or update \(Brand.name) on the Mac to restore it."

/// A host's own capture or helper error, in words for this phone.
///
/// The host writes its helper errors for a developer at that Mac ("Run
/// `npm run build:sim-helper` in apps/desktop."). Those few are reworded;
/// every other sentence is the Mac's own and is shown as it wrote it.
func appleHostErrorMessage(_ raw: String) -> String {
  if raw.range(
    of: "simulator helper binary is missing|simulator helper (client )?has been disposed|simulator helper exited",
    options: [.regularExpression, .caseInsensitive]
  ) != nil {
    return appleDeviceHelperMissingMessage
  }
  if raw.range(of: "simulator helper is not running yet", options: .caseInsensitive) != nil {
    return "The simulator helper on your Mac is still starting. Try again in a moment."
  }
  return raw
}

/// Wire error code the Mac sends when a simulator is powered off.
let appleDeviceOffCode = "APPLE_DEVICE_OFF"

/// True when the status reports a booted simulator.
func appleDeviceIsBooted(_ status: AppleDeviceStatus?) -> Bool {
  status?.device?.state?.caseInsensitiveCompare("booted") == .orderedSame
}

/// True when a stream ticket or socket error means the simulator is simply
/// powered off (whether `APPLE_DEVICE_OFF` arrived in `ADEErrorCode` or inside
/// the message string).
func appleErrorIsDeviceOff(_ error: Error) -> Bool {
  let nsError = error as NSError
  if (nsError.userInfo["ADEErrorCode"] as? String) == appleDeviceOffCode { return true }
  return appleMessageIsDeviceOff(nsError.localizedDescription)
}

func appleMessageIsDeviceOff(_ raw: String) -> Bool {
  raw.contains(appleDeviceOffCode)
    || raw.localizedCaseInsensitiveContains("watching a device never boots it")
}

/// Clean, human-readable name for the simulator (prefers CoreSimulator's model
/// name and never leaks a 2-part `DAEX · <lane>` name as the device title).
func appleDeviceDisplayName(_ status: AppleDeviceStatus?, folds: Bool = false) -> String {
  if let model = status?.device?.modelName?.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty {
    return model
  }
  let fallback = folds ? "iPhone Duo" : (appleDeviceFamilyLabel(status?.device?.family) ?? "iPhone")
  guard let raw = status?.device?.name?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
    return fallback
  }
  let parts = raw.components(separatedBy: " · ").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
  if parts.count >= 3, parts[0] == Brand.name || parts[0] == "ADE" {
    return parts.last ?? fallback
  }
  if parts.count == 2, parts[0] == Brand.name || parts[0] == "ADE" {
    // Lane-scoped simulator names follow `DAEX · <laneName>`; only show the
    // second segment when it is actually a hardware model, never a lane title.
    let second = parts[1]
    if second.localizedCaseInsensitiveHasPrefix("iPhone")
      || second.localizedCaseInsensitiveHasPrefix("iPad")
      || second.localizedCaseInsensitiveHasPrefix("Apple Watch") {
      return second
    }
    return fallback
  }
  return raw
}

private extension String {
  func localizedCaseInsensitiveHasPrefix(_ prefix: String) -> Bool {
    range(of: prefix, options: [.anchored, .caseInsensitive]) != nil
  }
}

/// Formats a CoreSimulator runtime identifier (`com.apple.CoreSimulator.SimRuntime.iOS-27-1`)
/// or short version string into a concise display label (`iOS 27.1`).
func appleRuntimeLabel(_ runtime: String?) -> String? {
  guard let raw = runtime?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
  let tail = raw.components(separatedBy: "SimRuntime.").last ?? raw
  if tail.hasPrefix("iOS-") {
    return "iOS " + tail.dropFirst(4).replacingOccurrences(of: "-", with: ".")
  }
  if tail.hasPrefix("watchOS-") {
    return "watchOS " + tail.dropFirst(8).replacingOccurrences(of: "-", with: ".")
  }
  if tail.hasPrefix("tvOS-") {
    return "tvOS " + tail.dropFirst(5).replacingOccurrences(of: "-", with: ".")
  }
  if tail.hasPrefix("xrOS-") || tail.hasPrefix("visionOS-") {
    let prefix = tail.hasPrefix("xrOS-") ? 5 : 9
    return "visionOS " + tail.dropFirst(prefix).replacingOccurrences(of: "-", with: ".")
  }
  return tail
}

/// Strips raw wire codes (`APPLE_*:`), CLI backtick hints, and multi-sentence
/// diagnostic paragraphs before showing a stream or action error to a person.
func appleSanitizedErrorMessage(_ raw: String) -> String {
  var text = appleHostErrorMessage(raw).trimmingCharacters(in: .whitespacesAndNewlines)
  if text.isEmpty { return "Couldn't reach the simulator." }
  // Strip leading ALL_CAPS wire error code prefixes ("APPLE_XYZ: ...").
  if let range = text.range(of: #"^[A-Z][A-Z0-9_]{2,}:\s*"#, options: .regularExpression) {
    text = String(text[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
  }
  // Drop raw CLI command hints ("start it with `daex apple ...`").
  if text.contains("`") {
    if let firstSentence = text.components(separatedBy: ". ").first, !firstSentence.contains("`"), !firstSentence.isEmpty {
      text = firstSentence.hasSuffix(".") ? firstSentence : "\(firstSentence)."
    } else {
      text = text.replacingOccurrences(of: #"`[^`]+`"#, with: "", options: .regularExpression)
        .replacingOccurrences(of: #"\s{2,}"#, with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
    }
  }
  return text.isEmpty ? "Couldn't reach the simulator." : text
}

/// Why the Mac refused a stream ticket, in words.
///
/// The one refusal worth rewording is `APPLE_DEVICE_OFF`: the simulator is
/// powered off, and watching from the phone never boots it. The host's
/// message is "APPLE_DEVICE_OFF: {name} is off. …", so the name is kept.
/// A missing helper gets its own sentence (`appleHostErrorMessage`); anything
/// else is shown as the host wrote it.
func appleStreamTicketFailureMessage(_ raw: String) -> String {
  guard let code = raw.range(of: "APPLE_DEVICE_OFF") else { return appleHostErrorMessage(raw) }
  let tail = raw[code.upperBound...].drop { $0 == ":" || $0 == " " }
  if let off = tail.range(of: " is off") {
    let name = tail[..<off.lowerBound].trimmingCharacters(in: .whitespaces)
    if !name.isEmpty { return "\(name) is off on your Mac. Start it in \(Brand.name) on the Mac to watch it here." }
  }
  return "The simulator is off on your Mac. Start it in \(Brand.name) on the Mac to watch it here."
}

/// Why there is no device to watch. Mirrors the host's `unavailable` reasons.
func appleDeviceUnavailableMessage(_ reason: String?) -> String {
  switch reason {
  case "unsupported":
    return "Simulators aren't available on this machine."
  case "desktop_not_attached", "desktop_not_attached_for_project":
    return "\(Brand.name) Desktop doesn't have this project open. Open it on your Mac to watch its simulator."
  case "no_device":
    return "No simulator is open in this lane."
  case "error":
    return "Couldn't read the simulator's state."
  default:
    return "No simulator is open in this lane."
  }
}

// MARK: - Record framing

/// One record off the binary stream.
///
/// The framing is ADE's existing simulator-video wire format, defined by
/// `apps/desktop/src/shared/types/iosSimulator.ts` and reproduced in the sim
/// helper's `VideoRecord.swift`. Big-endian, a 12-byte header then the payload:
///
///     0..3   magic  0xADE1F00D
///     4      type   1 = config, 2 = access unit
///     5      flags  bit 0 = keyframe, bit 1 = in-band frame metadata present
///     6      rotation quarter-turns clockwise (0..3) when bit 1 set, else 0
///     7      screen / display id (0 = unknown, 1 = cover, 3 = inner) when bit 1 set, else 0
///     8..11  payload length
enum AppleStreamRecord: Equatable {
  case config(codec: String, width: Int?, height: Int?, annexB: Bool)
  case accessUnit(keyframe: Bool, bytes: Data, rotation: AppleDisplayRotation? = nil, screenID: UInt8? = nil)
}

struct AppleStreamProtocolError: LocalizedError, Equatable {
  let message: String
  var errorDescription: String? { message }
}

/// Incremental reader for the framed byte stream.
///
/// Deliberately free of `URLSession` and of AVFoundation: the viewer owns the
/// socket and the decoder, and a test feeds this hand-built chunks. A WebSocket
/// preserves message boundaries where a chunked HTTP body does not, but the
/// brain is free to coalesce or split records across frames when it pipes the
/// helper's stream through, so this must still reassemble across chunks.
struct AppleStreamRecordParser {
  static let magic: UInt32 = 0xADE1_F00D
  static let headerBytes = 12
  static let typeConfig: UInt8 = 1
  static let typeAccessUnit: UInt8 = 2
  static let flagKeyframe: UInt8 = 1
  static let flagHasFrameMeta: UInt8 = 1 << 1

  /// A record larger than this is not something the host sends. Refusing it
  /// stops a desynchronised reader from allocating on a length it misread.
  static let maxRecordBytes = 16 * 1024 * 1024

  private var buffer = Data()

  var pendingBytes: Int { buffer.count }

  mutating func reset() {
    buffer = Data()
  }

  mutating func push(_ chunk: Data) throws -> [AppleStreamRecord] {
    if buffer.isEmpty {
      buffer = chunk
    } else {
      buffer.append(chunk)
    }
    var records: [AppleStreamRecord] = []
    var offset = 0
    while buffer.count - offset >= Self.headerBytes {
      let header = buffer.subdata(in: rangeIn(buffer, offset, Self.headerBytes))
      let magic = Self.readUInt32(header, 0)
      guard magic == Self.magic else {
        throw AppleStreamProtocolError(message: "The simulator video stream is not framed as expected.")
      }
      let type = header[header.startIndex + 4]
      let flags = header[header.startIndex + 5]
      let length = Int(Self.readUInt32(header, 8))
      guard length <= Self.maxRecordBytes else {
        throw AppleStreamProtocolError(message: "The simulator video stream declared a \(length) byte record.")
      }
      let end = offset + Self.headerBytes + length
      guard buffer.count >= end else { break }
      let payload = buffer.subdata(in: rangeIn(buffer, offset + Self.headerBytes, length))
      if type == Self.typeConfig {
        records.append(try Self.decodeConfig(payload))
      } else if type == Self.typeAccessUnit {
        let hasMeta = (flags & Self.flagHasFrameMeta) != 0
        let rotation: AppleDisplayRotation?
        let screenID: UInt8?
        if hasMeta {
          let turns = Int(header[header.startIndex + 6] & 0x03)
          rotation = AppleDisplayRotation(rawValue: turns * 90) ?? .upright
          let rawScreen = header[header.startIndex + 7]
          screenID = rawScreen > 0 ? rawScreen : nil
        } else {
          rotation = nil
          screenID = nil
        }
        records.append(.accessUnit(
          keyframe: (flags & Self.flagKeyframe) != 0,
          bytes: payload,
          rotation: rotation,
          screenID: screenID
        ))
      }
      // Any other type is a record this build has no use for. Skipping it by
      // its declared length keeps the reader in sync with a newer host rather
      // than treating an addition as corruption.
      offset = end
    }
    // Re-base rather than slice: `Data` slices keep the parent's indices alive,
    // so a stream that never fully drains would grow an ever-offset buffer.
    buffer = offset == 0 ? buffer : Data(buffer.suffix(from: buffer.startIndex + offset))
    return records
  }

  private func rangeIn(_ data: Data, _ offset: Int, _ count: Int) -> Range<Data.Index> {
    (data.startIndex + offset)..<(data.startIndex + offset + count)
  }

  private static func readUInt32(_ data: Data, _ offset: Int) -> UInt32 {
    let i = data.startIndex + offset
    return (UInt32(data[i]) << 24) | (UInt32(data[i + 1]) << 16) | (UInt32(data[i + 2]) << 8) | UInt32(data[i + 3])
  }

  private static func decodeConfig(_ payload: Data) throws -> AppleStreamRecord {
    guard
      let object = try? JSONSerialization.jsonObject(with: payload),
      let dict = object as? [String: Any]
    else {
      throw AppleStreamProtocolError(message: "The simulator video stream sent an unreadable configuration.")
    }
    guard let codec = dict["codec"] as? String, !codec.isEmpty else {
      throw AppleStreamProtocolError(message: "The simulator video stream sent no codec.")
    }
    let width = (dict["width"] as? NSNumber)?.intValue
    let height = (dict["height"] as? NSNumber)?.intValue
    // `annexB` defaults to true: the helper only ever writes Annex-B, and a
    // host that omits the flag is the helper's own stream.
    let annexB = (dict["annexB"] as? Bool) ?? true
    return .config(codec: codec, width: width, height: height, annexB: annexB)
  }
}

// MARK: - Health state machine

/// What the viewer is doing, as one value the view renders directly.
enum AppleStreamPhase: Equatable {
  case idle
  /// Asking the host for a ticket.
  case requestingTicket
  /// Socket dialing, or dialed and waiting on the first decoded frame.
  case connecting
  case streaming
  /// Connected but no frames for longer than the watchdog allows.
  case stalled
  /// A transient drop (the relay's bridge race, a lost connection, a first
  /// frame that never came) the viewer is already redialing by itself.
  case reconnecting
  /// Terminal until the user reconnects. Carries the host's own sentence where
  /// there is one.
  case failed(String)
  /// The connected Mac does not advertise the Apple stream commands at all.
  case unsupported
}

/// Health policy for the viewer, kept pure so the two timeouts that decide
/// whether a stream is alive are tested rather than observed.
///
/// Both numbers come from the phase 4 contract: 5 s to the first frame, 3 s
/// between frames once running. They are separate because they mean different
/// things — a stream that never starts is a broken pipe, a stream that stops is
/// a wedged capture — and the viewer says so differently.
struct AppleStreamHealth: Equatable {
  static let firstFrameTimeout: TimeInterval = 5
  static let frameWatchdog: TimeInterval = 5
  /// Transient stalls or auto-redials shorter than this keep Control mode
  /// active so a fold handoff or Wi-Fi hiccup never kicks the user out of Take over.
  static let softControlGrace: TimeInterval = 8

  private(set) var phase: AppleStreamPhase = .idle

  /// A new dial is on its way: the last picture stays up meanwhile.
  var isDialing: Bool {
    switch phase {
    case .requestingTicket, .connecting, .reconnecting: return true
    case .idle, .streaming, .stalled, .failed, .unsupported: return false
    }
  }

  /// When the socket opened; the first-frame timeout runs from here.
  private(set) var openedAt: Date?
  private(set) var lastFrameAt: Date?
  /// True once any frame has been decoded on the current socket, so a stall is
  /// reported as a stall rather than as a stream that never started.
  private(set) var sawFrame = false

  mutating func requestTicket() {
    phase = .requestingTicket
    openedAt = nil
    lastFrameAt = nil
    sawFrame = false
  }

  mutating func connecting() {
    phase = .connecting
    openedAt = nil
    lastFrameAt = nil
    sawFrame = false
  }

  mutating func socketOpened(at date: Date) {
    // Stay in `.connecting`: an open socket with no picture is still, to the
    // person holding the phone, a stream that has not started.
    phase = .connecting
    openedAt = date
    sawFrame = false
  }

  mutating func frameDecoded(at date: Date) {
    phase = .streaming
    sawFrame = true
    lastFrameAt = date
    if openedAt == nil { openedAt = date }
  }

  mutating func fail(_ message: String) {
    phase = .failed(message)
  }

  /// An automatic redial is pending. Not a failure: no Reconnect is offered.
  mutating func reconnecting() {
    phase = .reconnecting
    openedAt = nil
    lastFrameAt = nil
    sawFrame = false
  }

  mutating func markUnsupported() {
    phase = .unsupported
  }

  /// Back to nothing — used when the viewer goes hidden, so returning starts a
  /// clean connect rather than inheriting a stale watchdog.
  mutating func reset() {
    phase = .idle
    openedAt = nil
    lastFrameAt = nil
    sawFrame = false
  }

  /// Advances the two timers. Idempotent, so the viewer can call it from a
  /// display-rate timer without the phase flapping.
  mutating func tick(now: Date) {
    switch phase {
    case .connecting:
      guard let openedAt, !sawFrame else { return }
      if now.timeIntervalSince(openedAt) >= Self.firstFrameTimeout {
        phase = .stalled
      }
    case .streaming:
      guard let lastFrameAt else { return }
      if now.timeIntervalSince(lastFrameAt) >= Self.frameWatchdog {
        phase = .stalled
      }
    case .idle, .requestingTicket, .stalled, .reconnecting, .failed, .unsupported:
      return
    }
  }

  /// The line the viewer puts under the picture for the current phase.
  var statusMessage: String? {
    switch phase {
    case .idle: return nil
    case .requestingTicket: return "Asking your Mac for the stream…"
    case .connecting: return "Connecting…"
    case .streaming: return nil
    case .stalled: return sawFrame ? "The stream stopped sending frames." : "No frames arrived."
    case .reconnecting: return "Reconnecting…"
    case .failed(let message): return message
    case .unsupported: return appleDeviceHostUnsupportedMessage
    }
  }

  /// Whether the Reconnect affordance should be offered. Never during a connect
  /// in flight — a second dial on top of the first is the fastest way to leave
  /// two sockets attached to one capture.
  var offersReconnect: Bool {
    switch phase {
    case .stalled, .failed: return true
    case .idle, .requestingTicket, .connecting, .reconnecting, .streaming, .unsupported: return false
    }
  }
}

// MARK: - Automatic redial

/// One way the stream socket ended.
struct AppleStreamSocketFailure: Equatable {
  let message: String
  /// A drop a fresh ticket and a redial usually cure, as opposed to a refusal
  /// (an expired pass, a stream this phone cannot decode, the Mac's own error)
  /// that would fail the same way again.
  let transient: Bool
}

/// When the viewer redials by itself instead of showing the failure.
///
/// Kept pure so the budget and the guards are tested rather than observed.
/// A few quick tries, each with a fresh single-use ticket. The budget refills
/// only once a stream has stayed up for `steadyAfter` seconds, so a stream
/// that decodes one keyframe and drops does not redial forever; and a viewer
/// session redials by itself at most `sessionCeiling` times before it offers
/// Reconnect. `reset()` (Reconnect, or the viewer closing) clears both.
struct AppleStreamRetryPolicy: Equatable {
  /// The pause before each automatic try. Its length is the budget.
  static let delays: [TimeInterval] = [0.5, 1.5, 3]
  /// How long a stream must keep decoding after it opens before the budget
  /// refills.
  static let steadyAfter: TimeInterval = 5
  /// Automatic redials per viewer session, however steady the stream was
  /// between them.
  static let sessionCeiling = 10

  private(set) var attempts = 0
  private(set) var sessionRedials = 0
  private var openedAt: Date?

  /// The pause before the next try, or nil when the viewer must show the
  /// failure instead: a refusal, a hidden or closed viewer, a spent budget.
  mutating func nextDelay(transient: Bool, started: Bool, visible: Bool) -> TimeInterval? {
    guard transient, started, visible,
          attempts < Self.delays.count, sessionRedials < Self.sessionCeiling else { return nil }
    defer {
      attempts += 1
      sessionRedials += 1
      openedAt = nil
    }
    return Self.delays[attempts]
  }

  /// The socket opened: the steady clock starts.
  mutating func streamOpened(at now: Date) {
    openedAt = now
  }

  /// A frame decoded: once the stream has been up `steadyAfter` seconds, the
  /// budget refills.
  mutating func frameDecoded(at now: Date) {
    guard attempts > 0, let openedAt, now.timeIntervalSince(openedAt) >= Self.steadyAfter else { return }
    attempts = 0
  }

  mutating func reset() {
    attempts = 0
    sessionRedials = 0
    openedAt = nil
  }
}

// MARK: - Stream URL resolution

/// Turns a ticket into the URL actually dialed.
///
/// The ticket's `url` is nullable and in practice always null: the host mints
/// tickets without knowing which transport the requester came in on, so it
/// refuses to guess an absolute address. `path` (`/apple/stream/<ticket>`) is
/// the documented answer, and resolving it is the client's job — which means
/// this function has to know the difference between the two routes:
///
/// - **Direct.** The connected sync endpoint is `ws://host:port`, so the path
///   is appended by ordinary URL arithmetic and the token rides the query.
/// - **Relay.** The endpoint is `wss://relay/connect/<machineKey>`, and the
///   tab is paired with a brain-side pipe that dials loopback itself. The path
///   cannot be appended to the relay's own URL; it rides as `kind=apple-stream`
///   plus `path=<local path>?token=<token>`, which the brain validates against
///   a strict regex before dialing. This mirrors `resolveAppleStreamUrl` in
///   `apps/desktop/src/renderer/webclient/adapter/appleDevice.ts` — the web
///   client and the phone must resolve identically or one of them silently
///   dials the relay's root.
///
/// The token also rides an `Authorization: Bearer` header on the direct route
/// (the server accepts either), but the query is what survives the relay.
func appleStreamSocketURL(
  ticketURL: String?,
  path ticketPath: String?,
  token: String?,
  connectedAddress: String?,
  fallbackPort: Int
) -> URL? {
  let absolute = (ticketURL ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
  let path = (ticketPath ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

  // An absolute URL, if a future host ever sends one, is authoritative: only
  // it can know about a route this phone cannot see.
  if !absolute.isEmpty,
     absolute.range(of: "^[a-z][a-z0-9+.-]*://", options: [.regularExpression, .caseInsensitive]) != nil {
    guard var components = URLComponents(string: absolute) else { return nil }
    guard appleStreamNormalizeScheme(&components) else { return nil }
    appleStreamAppendTokenIfAbsent(&components, token: token)
    return components.url
  }

  let localPath = path.isEmpty ? absolute : path
  guard localPath.hasPrefix("/") else { return nil }
  guard
    let connectedAddress,
    let baseString = syncWebSocketURLString(host: connectedAddress, port: fallbackPort),
    var base = URLComponents(string: baseString)
  else { return nil }
  guard appleStreamNormalizeScheme(&base) else { return nil }

  if base.path.range(of: "/connect/[^/]+$", options: .regularExpression) != nil {
    var items = base.queryItems ?? []
    items.removeAll { $0.name == "kind" || $0.name == "path" }
    items.append(URLQueryItem(name: "kind", value: appleStreamPipeKind))
    // The token rides inside the forwarded path, because the relay's own query
    // belongs to the pipe and is not passed through to the brain's socket.
    let forwarded: String
    if let token, !token.isEmpty, !localPath.contains("token=") {
      let separator = localPath.contains("?") ? "&" : "?"
      forwarded = "\(localPath)\(separator)token=\(token)"
    } else {
      forwarded = localPath
    }
    items.append(URLQueryItem(name: "path", value: forwarded))
    base.queryItems = items
    return base.url
  }

  let parts = localPath.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
  base.path = String(parts[0])
  base.query = parts.count > 1 ? String(parts[1]) : nil
  appleStreamAppendTokenIfAbsent(&base, token: token)
  return base.url
}

/// The relay pipe kind the brain matches on. Must stay byte-identical to
/// `APPLE_STREAM_PIPE_KIND` in `syncTunnelClientService.ts`; a mismatch makes
/// the brain dial its sync root instead of the stream and the viewer sees a
/// socket that opens and never sends a frame.
let appleStreamPipeKind = "apple-stream"

/// `http(s)` is upgraded rather than refused: a host naming its own HTTP origin
/// is naming the same listener. Anything else is not dialed at all.
private func appleStreamNormalizeScheme(_ components: inout URLComponents) -> Bool {
  switch components.scheme?.lowercased() {
  case "http": components.scheme = "ws"
  case "https": components.scheme = "wss"
  case "ws", "wss": break
  default: return false
  }
  return true
}

private func appleStreamAppendTokenIfAbsent(_ components: inout URLComponents, token: String?) {
  guard let token, !token.isEmpty else { return }
  var items = components.queryItems ?? []
  guard !items.contains(where: { $0.name == "token" }) else { return }
  items.append(URLQueryItem(name: "token", value: token))
  components.queryItems = items
}

// MARK: - Decoder

/// How one frame sits on the stage: its turn and its panel, from the record
/// header, and its size, from the parameter sets.
struct AppleStreamFrameGeometry: Equatable {
  var rotation: AppleDisplayRotation?
  var screenID: UInt8?
  var pixelSize: CGSize?
}

/// What the main actor hears from the decode queue. Never one event per frame:
/// see `AppleStreamDecoder.updateInterval`.
enum AppleStreamDecoderEvent {
  /// The stream described its video. False `annexB` cannot be decoded here.
  case config(pixels: CGSize?, annexB: Bool)
  /// The next frame sits differently. Sent before that frame is shown.
  case geometry(AppleStreamFrameGeometry)
  /// Frames are arriving. `tapToFrameMs` when a tap just reached the picture.
  case frame(at: Date, tapToFrameMs: Double?)
}

/// A live stream's numbers, written for each frame on the decode queue and
/// read a few times a second on the main actor.
final class AppleStreamTelemetry: @unchecked Sendable {
  private let lock = NSLock()
  private var probe = AppleTapLatencyProbe()
  private var meter = AppleStreamRateMeter()

  /// A gesture just left the phone.
  func gestureSent(at date: Date) {
    lock.withLock { probe.gestureSent(at: date) }
  }

  func received(bytes: Int, at date: Date) {
    lock.withLock { meter.record(bytes: bytes, at: date) }
  }

  /// A decoded frame. Returns the latency in ms when it ends a sample.
  func decoded(bytes: Int, keyframe: Bool, at date: Date) -> Double? {
    lock.withLock { probe.frame(bytes: bytes, keyframe: keyframe, at: date) }
  }

  func reading(now: Date) -> (fps: Int, kbps: Double, tapToFrameMs: Double?) {
    lock.withLock {
      meter.trim(now: now)
      return (meter.framesPerSecond, meter.kilobitsPerSecond, probe.medianMs)
    }
  }
}

/// The Apple device viewer's picture: a display layer it owns, fed by the
/// shared `H264SampleBufferFeeder` on the socket's own queue.
///
/// Decoding never waits for the main thread, with one bounded exception: a
/// frame that sits differently (a turn, a fold, a new size) is held until the
/// stage has laid out for it, or for `layoutWait`, whichever is first. Frame N
/// therefore never shows with frame N-1's layout. The frames behind it wait in
/// order, and the socket still acks them as they arrive.
///
/// The helper's access units carry SPS/PPS inline on every keyframe, so the
/// format is built from any keyframe and rebuilt when the parameter sets
/// change mid-stream.
final class AppleStreamDecoder: @unchecked Sendable {
  /// How often a steady stream reports to the main actor.
  static let updateInterval: TimeInterval = 0.25
  /// Three frames at 60 Hz: a main thread busier than this loses the match
  /// between one frame and its layout, and the picture goes on.
  static let layoutWait: DispatchTimeInterval = .milliseconds(50)

  let layer = AVSampleBufferDisplayLayer()
  let telemetry = AppleStreamTelemetry()
  @MainActor private(set) var presentedSize: CGSize?
  /// Called on the main actor with the connection the event came from.
  @MainActor var onEvent: ((AppleStreamDecoderEvent, Int) -> Void)?

  private let queue: DispatchQueue

  // Only on `queue` from here on.
  private let feeder = H264SampleBufferFeeder()
  private var connection = 0
  private var shown = AppleStreamFrameGeometry()
  private var lastUpdate = Date.distantPast
  private var reportedFrame = false
  /// The frame waiting for its layout, the records behind it, and the number
  /// that says which wait a wake-up belongs to.
  private var waiting: (unit: H264SampleBufferFeeder.Unit, bytes: Int)?
  private var backlog: [AppleStreamRecord] = []
  private var waitNumber = 0

  /// `requestKeyframe` is called on `queue` when the decoder cannot go on
  /// without one.
  init(queue: DispatchQueue, requestKeyframe: @escaping () -> Void) {
    self.queue = queue
    layer.videoGravity = .resizeAspect
    layer.backgroundColor = UIColor.black.cgColor
    feeder.keepsPictureWhileRecovering = true
    feeder.onNeedsKeyframe = requestKeyframe
    queue.async { [self] in feeder.attach(layer) }
  }

  /// Forgets the stream, and optionally its last picture.
  @MainActor
  func reset(removingDisplayedImage: Bool = true) {
    if removingDisplayedImage { presentedSize = nil }
    queue.async { [self] in
      clearWait()
      feeder.reset(removingDisplayedImage: removingDisplayedImage)
    }
  }

  /// One record from the socket, on `queue`.
  func consume(_ record: AppleStreamRecord, connection next: Int) {
    if next != connection {
      connection = next
      clearWait()
      shown = AppleStreamFrameGeometry()
      reportedFrame = false
    }
    if waiting != nil {
      backlog.append(record)
    } else {
      show(record)
    }
  }

  private func show(_ record: AppleStreamRecord) {
    switch record {
    case .config(let codec, let width, let height, let annexB):
      if annexB { feeder.setCodec(LiveVideoCodec.detect(fromConfigCodec: codec)) }
      var pixels: CGSize?
      if let width, let height, width > 0, height > 0 { pixels = CGSize(width: width, height: height) }
      send(.config(pixels: pixels, annexB: annexB))
    case .accessUnit(let keyframe, let bytes, let rotation, let screenID):
      telemetry.received(bytes: bytes.count, at: Date())
      let unit = feeder.read(annexB: bytes, keyframe: keyframe)
      var next = shown
      if let rotation { next.rotation = rotation }
      if let screenID { next.screenID = screenID }
      if let size = unit.pixelSize, size.width > 0, size.height > 0 { next.pixelSize = size }
      guard next != shown, feeder.wouldDeliver(unit) else {
        decode(unit, bytes: bytes.count)
        return
      }
      shown = next
      waiting = (unit, bytes.count)
      waitNumber += 1
      let number = waitNumber
      send(.geometry(next)) { [weak self] in
        guard let self else { return }
        self.queue.async { self.endWait(number) }
      }
      queue.asyncAfter(deadline: .now() + Self.layoutWait) { [weak self] in self?.endWait(number) }
    }
  }

  private func endWait(_ number: Int) {
    guard number == waitNumber, let held = waiting else { return }
    waiting = nil
    decode(held.unit, bytes: held.bytes)
    while waiting == nil, !backlog.isEmpty {
      show(backlog.removeFirst())
    }
  }

  private func clearWait() {
    waiting = nil
    backlog.removeAll()
    waitNumber += 1
  }

  /// A unit that only carried parameter sets, or a P-frame held until the next
  /// keyframe, is not a frame, so it does not feed the frame watchdog.
  private func decode(_ unit: H264SampleBufferFeeder.Unit, bytes: Int) {
    guard feeder.feed(unit) == .enqueued else { return }
    let now = Date()
    let tapMs = telemetry.decoded(bytes: bytes, keyframe: unit.keyframe, at: now)
    guard tapMs != nil || !reportedFrame || now.timeIntervalSince(lastUpdate) >= Self.updateInterval else { return }
    reportedFrame = true
    lastUpdate = now
    send(.frame(at: now, tapToFrameMs: tapMs))
  }

  private func send(_ event: AppleStreamDecoderEvent, then: (() -> Void)? = nil) {
    let source = connection
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self else { return }
        if case .geometry(let geometry) = event, let size = geometry.pixelSize { self.presentedSize = size }
        self.onEvent?(event, source)
      }
      then?()
    }
  }
}

// MARK: - Layer host

/// Hosts the decoder's `AVSampleBufferDisplayLayer`.
///
/// The layer belongs to the decoder, not to this view: SwiftUI rebuilds a
/// representable freely, and a layer recreated on a rebuild would drop the
/// format description and stall until the next keyframe.
struct AppleStreamLayerView: UIViewRepresentable {
  let layer: AVSampleBufferDisplayLayer
  /// The view is a hair off the picture's own shape (`pictureRect` snapped it
  /// to the glass), so the picture stretches to it instead of leaving a sliver.
  var fills = false

  func makeUIView(context: Context) -> AppleStreamLayerHostView {
    let view = AppleStreamLayerHostView()
    updateUIView(view, context: context)
    return view
  }

  func updateUIView(_ uiView: AppleStreamLayerHostView, context: Context) {
    let gravity: AVLayerVideoGravity = fills ? .resize : .resizeAspect
    if layer.videoGravity != gravity { layer.videoGravity = gravity }
    uiView.install(layer)
  }
}

final class AppleStreamLayerHostView: UIView {
  private weak var installed: AVSampleBufferDisplayLayer?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .black
    isUserInteractionEnabled = false
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func install(_ next: AVSampleBufferDisplayLayer) {
    guard installed !== next else { return }
    installed?.removeFromSuperlayer()
    layer.addSublayer(next)
    installed = next
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    // No implicit animation: the layer is resized on rotation and on the first
    // frame, and an animated bounds change makes the picture visibly swim.
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    installed?.frame = bounds
    CATransaction.commit()
  }
}

/// Bitrate as the stream stats say it. Sub-megabit reads in kb/s because "0.8 Mb/s"
/// is a worse answer than "800 kb/s" for the number people are watching drop.
func appleStreamBitrateLabel(kbps: Double) -> String {
  guard kbps > 0 else { return "0 kb/s" }
  if kbps < 1000 { return "\(Int(kbps.rounded())) kb/s" }
  return String(format: "%.1f Mb/s", kbps / 1000)
}

// MARK: - Socket

/// The binary stream socket.
///
/// Separate from `SyncService`'s socket on purpose: video never rides the JSON
/// envelope. The same `URLSessionWebSocketTask` works for both the direct and
/// the relay path — the relay forwards binary frames verbatim — so there is one
/// client here and the host's ticket decides which one it is.
///
/// Every batch of records is acked (`{t:"ack",n}`, the count received on this
/// socket). The relay times those acks, which is the only way it can see a
/// queue building between the Mac and the phone when the socket it writes to
/// is the tunnel's loopback pipe; past its budget it skips frames and resumes
/// at a keyframe, and it answers with `{t:"stats"}`. A host that predates
/// pacing ignores the acks.
///
/// The receive loop, the parser and every send run on `queue`, never on the
/// main thread: a scroll or a layout must not delay an ack, or the relay reads
/// the phone's own work as a slow network. The callbacks come back on the main
/// actor, in order, and only for the connection that is still open.
final class AppleStreamSocket: NSObject, @unchecked Sendable {
  /// The least time between two keyframe requests. A keyframe takes about one
  /// round trip, and the frames before it must not each ask for another.
  static let keyframeInterval: TimeInterval = 0.5
  /// The hinge goes out at most once a display frame.
  static let hingeInterval: TimeInterval = 1.0 / 60

  let queue = DispatchQueue(label: "com.ade.ios.apple-stream", qos: .userInteractive)
  /// Dedicated send lane for live touch & hinge packets so outgoing finger
  /// input never queues behind incoming 60 fps video parsing and decode.
  private let inputQueue = DispatchQueue(label: "com.ade.ios.apple-stream-input", qos: .userInteractive)
  private let taskLock = NSLock()
  private var activeTask: URLSessionWebSocketTask?

  @MainActor var onOpen: (() -> Void)?
  @MainActor var onError: ((AppleStreamSocketFailure) -> Void)?
  @MainActor var onStats: ((AppleStreamNetworkStats) -> Void)?
  @MainActor var onPosture: ((AppleStreamPosture) -> Void)?
  /// The host's `{t:"control"}` note: this viewer's control is `taken` or `ended`.
  @MainActor var onControlNote: ((String) -> Void)?
  /// The connection the main actor asked for last. `connect` and `close` both
  /// change it, so a callback of an earlier one is dropped.
  @MainActor private(set) var connection = 0

  // Only on `queue` from here on.
  /// Each record, on `queue`, with its connection. Set before the first dial.
  private var onRecord: ((AppleStreamRecord, Int) -> Void)?
  private var task: URLSessionWebSocketTask?
  private var session: URLSession?
  private var live = 0
  private var parser = AppleStreamRecordParser()
  private var visible = true
  /// Records received on this socket; what an ack reports.
  private var received = 0
  /// One failure per connection: a server close arrives both as a failed
  /// receive and as `didCloseWith`, and two reports would schedule two redials.
  private var failureReported = false
  private var lastKeyframeRequest = Date.distantPast
  private var lastHingeSend = Date.distantPast
  /// The newest hinge message that waits for its slot.
  private var pendingHinge: [String: Any]?

  /// `handler` runs on `queue`.
  func receiveRecords(_ handler: @escaping (AppleStreamRecord, Int) -> Void) {
    queue.async { self.onRecord = handler }
  }

  @MainActor
  func connect(url: URL, token: String?) {
    connection += 1
    let next = connection
    var request = URLRequest(url: url)
    if let token, !token.isEmpty {
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    queue.async { [request] in self.open(request, connection: next) }
  }

  /// Tells the host whether anyone is looking. The brain stops forwarding on
  /// `hidden` — and asks the helper to stop capturing when no local viewer is
  /// left — so this is what keeps a backgrounded phone from holding a capture
  /// open on someone's Mac.
  func setVisible(_ visible: Bool) {
    queue.async {
      self.visible = visible
      self.send(["t": visible ? "visible" : "hidden"])
    }
  }

  @MainActor
  func close() {
    connection += 1
    queue.async { self.tearDown() }
  }

  // MARK: Live input

  /// The hinge as the phone's sensor reads it, or a deliberate rest `pose`.
  /// Fire and forget, at most 60 times a second; a newer value replaces one
  /// that has not left yet, because a hinge is where it is now.
  func sendLiveHinge(angle: Double?, panel: String, orientation: String?, pose: String?) {
    var message: [String: Any] = ["t": "hinge", "panel": panel]
    if let angle, angle.isFinite { message["a"] = (angle * 100).rounded() / 100 }
    if let orientation { message["o"] = orientation }
    if let pose { message["pose"] = pose }
    queue.async { [message] in
      let waiting = self.pendingHinge != nil
      self.pendingHinge = message
      guard !waiting else { return }
      let wait = Self.hingeInterval - Date().timeIntervalSince(self.lastHingeSend)
      if wait <= 0 {
        self.flushHinge()
      } else {
        self.queue.asyncAfter(deadline: .now() + wait) { self.flushHinge() }
      }
    }
  }

  /// Part of one gesture: `[dtMs, x, y]` or `[dtMs, x, y, x2, y2]` rows, with
  /// the points as fractions of the raw frame. Fire and forget, in order, and
  /// never replaced: the times are what makes a flick a flick.
  ///
  /// Dispatched on `inputQueue` directly to the live WebSocket task so touch
  /// uplink never sits behind video frame parsing/decoding on `queue`.
  func sendLiveTouch(gestureId: Int, phase: String, screenId: Int?, samples: [[Double]]) {
    sendLiveInput(Self.encodeLiveTouchJSON(gestureId: gestureId, phase: phase, screenId: screenId, samples: samples))
  }

  /// One finished live input message (`LiveSurfaceInput`), on the same lane as
  /// a touch: fire and forget, in order, never behind the video.
  func sendLiveInput(_ text: String) {
    inputQueue.async { [weak self] in
      guard let task = self?.currentTask() else { return }
      task.send(.string(text)) { _ in }
    }
  }

  private func currentTask() -> URLSessionWebSocketTask? {
    taskLock.withLock { activeTask }
  }

  /// Direct JSON builder for the 120 Hz touch hot path — avoids Objective-C
  /// `NSNumber`/`NSArray` bridging inside `JSONSerialization` on every sample.
  private static func encodeLiveTouchJSON(
    gestureId: Int,
    phase: String,
    screenId: Int?,
    samples: [[Double]]
  ) -> String {
    var out = "{\"t\":\"touch\",\"g\":\(gestureId),\"p\":\"\(phase)\""
    if let screenId {
      out += ",\"scr\":\(screenId)"
    }
    out += ",\"s\":["
    var wroteRow = false
    for row in samples {
      guard row.allSatisfy(\.isFinite) else { continue }
      if wroteRow { out.append(",") }
      wroteRow = true
      out.append("[")
      for (colIndex, value) in row.enumerated() {
        if colIndex > 0 { out.append(",") }
        out += String(value)
      }
      out.append("]")
    }
    out += "]}"
    return out
  }

  /// Asks the host for a keyframe now, instead of at its next interval.
  func requestKeyframe() {
    queue.async {
      let now = Date()
      guard now.timeIntervalSince(self.lastKeyframeRequest) >= Self.keyframeInterval else { return }
      self.lastKeyframeRequest = now
      self.send(["t": "keyframe"])
    }
  }

  // MARK: On the queue

  private func flushHinge() {
    guard let message = pendingHinge else { return }
    pendingHinge = nil
    lastHingeSend = Date()
    send(message)
  }

  private func open(_ request: URLRequest, connection next: Int) {
    tearDown()
    live = next
    failureReported = false
    received = 0
    // The host starts every viewer at a keyframe; ask only when it did not.
    lastKeyframeRequest = Date()
    let configuration = URLSessionConfiguration.ephemeral
    // Interactive low-latency AV Wi-Fi QoS (WMM AC_VI) and no disk cache I/O.
    configuration.networkServiceType = .responsiveAV
    // A viewer that cannot reach the Mac should say so, not sit on a spinner
    // until the system's default minute is up.
    configuration.timeoutIntervalForRequest = 15
    configuration.waitsForConnectivity = false
    let callbacks = OperationQueue()
    callbacks.maxConcurrentOperationCount = 1
    callbacks.underlyingQueue = queue
    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: callbacks)
    let task = session.webSocketTask(with: request)
    task.priority = URLSessionTask.highPriority
    self.session = session
    self.task = task
    taskLock.withLock { self.activeTask = task }
    task.resume()
    receive(from: task)
  }

  private func tearDown() {
    taskLock.withLock { self.activeTask = nil }
    task?.cancel(with: .goingAway, reason: nil)
    task = nil
    session?.invalidateAndCancel()
    session = nil
    parser.reset()
    pendingHinge = nil
  }

  private func receive(from task: URLSessionWebSocketTask) {
    // The session's delegate queue runs on `queue`, so this arrives there.
    task.receive { [weak self] result in self?.handle(result, from: task) }
  }

  private func handle(
    _ result: Result<URLSessionWebSocketTask.Message, Error>,
    from task: URLSessionWebSocketTask
  ) {
    guard self.task === task else { return }
    switch result {
    case .failure(let error):
      // A peer close fails the pending receive too. Its close code says more
      // than the generic socket error does, so it wins when there is one.
      if task.closeCode != .invalid {
        let reason = task.closeReason.flatMap { String(data: $0, encoding: .utf8) }
        report(Self.failure(forCloseCode: task.closeCode.rawValue, reason: reason))
      } else {
        report(Self.failure(for: error))
      }
    case .success(let message):
      switch message {
      case .data(let data):
        ingest(data)
      case .string(let text):
        // The host's own channel: a text frame on a binary stream is how it
        // explains itself once the pipe is up, and how the relay reports pace.
        handleControl(text)
      @unknown default:
        break
      }
      if self.task === task { receive(from: task) }
    }
  }

  private func ingest(_ data: Data) {
    do {
      let records = try parser.push(data)
      guard !records.isEmpty else { return }
      received += records.count
      // Acked before decoding: the relay is measuring the network, and decode
      // time on this end is not a queue it can drain by skipping frames.
      if visible { send(["t": "ack", "n": received]) }
      for record in records { onRecord?(record, live) }
    } catch {
      report(AppleStreamSocketFailure(
        message: (error as? AppleStreamProtocolError)?.message ?? error.localizedDescription,
        transient: false
      ))
      tearDown()
    }
  }

  /// One text message to the host. A failed send is not worth reporting: the
  /// receive loop is about to report the same dead socket with a better
  /// sentence.
  private func send(_ message: [String: Any]) {
    guard let task,
          let data = try? JSONSerialization.data(withJSONObject: message),
          let text = String(data: data, encoding: .utf8)
    else { return }
    task.send(.string(text)) { _ in }
  }

  private func handleControl(_ text: String) {
    guard
      let data = text.data(using: .utf8),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return }
    if let stats = AppleStreamNetworkStats(control: object) {
      deliver { $0.onStats?(stats) }
      return
    }
    if let posture = AppleStreamPosture(control: object) {
      deliver { $0.onPosture?(posture) }
      return
    }
    if object["t"] as? String == "control", let state = object["state"] as? String {
      deliver { $0.onControlNote?(state) }
      return
    }
    // The host explaining itself: its own sentence, never redialed.
    let isError = object["t"] as? String == "error"
    if let message = (object["error"] as? String) ?? (isError ? object["message"] as? String : nil), !message.isEmpty {
      report(AppleStreamSocketFailure(message: appleHostErrorMessage(message), transient: false))
      tearDown()
    }
  }

  private func report(_ failure: AppleStreamSocketFailure) {
    guard !failureReported else { return }
    failureReported = true
    deliver { $0.onError?(failure) }
  }

  /// Runs `body` on the main actor, unless another connection replaced this
  /// one meanwhile. The main queue keeps the callbacks in order.
  private func deliver(_ body: @escaping @MainActor (AppleStreamSocket) -> Void) {
    let source = live
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self, self.connection == source else { return }
        body(self)
      }
    }
  }

  /// Close codes a redial usually cures: the relay's bridge race (4510), a
  /// relay forwarding failure (4509), a pre-ready buffer overflow (4506), and
  /// a connection that went away or dropped without a close frame.
  static let transientCloseCodes: Set<Int> = [1001, 1006, 4506, 4509, 4510]

  static func failure(forCloseCode code: Int, reason: String?) -> AppleStreamSocketFailure {
    AppleStreamSocketFailure(
      message: message(forCloseCode: code, reason: reason),
      transient: transientCloseCodes.contains(code)
    )
  }

  static func failure(for error: Error) -> AppleStreamSocketFailure {
    let nsError = error as NSError
    let transient: Bool
    switch (nsError.domain, nsError.code) {
    case (NSURLErrorDomain, NSURLErrorNetworkConnectionLost), (NSURLErrorDomain, NSURLErrorTimedOut):
      transient = true
    case (NSPOSIXErrorDomain, Int(ECONNRESET)), (NSPOSIXErrorDomain, Int(ENOTCONN)):
      transient = true
    default:
      transient = false
    }
    return AppleStreamSocketFailure(message: message(for: error), transient: transient)
  }

  /// The three close codes the brain actually sends.
  ///
  /// 4401 is the one worth wording carefully: tickets are single-use and live
  /// 60 seconds, so a viewer that sat on the sheet past the TTL — or that the
  /// user reconnected twice in a row — gets it routinely. It is not a broken
  /// Mac and must not read like one.
  static func message(forCloseCode code: Int, reason: String?) -> String {
    switch code {
    case 4401:
      return "The stream pass expired. Reconnect to get a new one."
    case 1012:
      return "The simulator stopped streaming."
    case 1000:
      return "The stream ended."
    default:
      if let reason, !reason.isEmpty { return reason }
      return "The Mac closed the stream."
    }
  }

  private static func message(for error: Error) -> String {
    let nsError = error as NSError
    if nsError.domain == NSURLErrorDomain {
      switch nsError.code {
      case NSURLErrorCancelled: return "The stream was closed."
      case NSURLErrorTimedOut: return "The stream timed out."
      case NSURLErrorCannotConnectToHost, NSURLErrorNetworkConnectionLost:
        return "Couldn't reach the stream on your Mac."
      default: break
      }
    }
    return nsError.localizedDescription
  }
}

/// Called on `queue`, through the session's delegate queue.
extension AppleStreamSocket: URLSessionWebSocketDelegate {
  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol proto: String?
  ) {
    guard task === webSocketTask else { return }
    deliver { $0.onOpen?() }
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    guard task === webSocketTask else { return }
    let text = reason.flatMap { String(data: $0, encoding: .utf8) }
    report(Self.failure(forCloseCode: closeCode.rawValue, reason: text))
  }
}

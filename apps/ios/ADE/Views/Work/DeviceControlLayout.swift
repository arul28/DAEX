import CoreGraphics
import SwiftUI

/// Where a device viewer puts the picture, its controls and the keyboard
/// field. The rule: a control never covers the device.
///
/// - Controls hidden: the picture has the whole stage.
/// - Controls shown: a bar stands under the picture, or at its trailing side
///   when the picture gets larger that way (a phone on its side, a closed
///   Duo, a wide pane).
/// - Folded: the picture has one half and the controls have the other, so
///   nothing to touch is in the fold. Half folded on a table, the controls
///   are on the half that lies flat. Immersive playback spans both halves.
struct DeviceControlLayout: Equatable {
  enum Placement: Equatable {
    /// A row under the picture.
    case bottom
    /// A column at the picture's trailing side.
    case side
    /// One whole half of a folded display.
    case half
  }

  var placement: Placement
  /// The area the picture is fitted in.
  var stage: CGRect
  /// The area the controls are centred in.
  var controls: CGRect
  /// The keyboard field's row.
  var field: CGRect
  /// The picture stands clear of the edges and gets a device's corners.
  var insetsPicture: Bool

  /// A 44 pt target and the bar's own edge.
  static let barThickness: CGFloat = 52
  static let fieldHeight: CGFloat = 60
  private static let gap: CGFloat = 10
  /// A half this small holds neither a picture nor controls.
  private static let minimumHalf: CGFloat = 160

  static func stageInsets(_ safe: EdgeInsets, typing: Bool) -> EdgeInsets {
    var insets = safe
    if typing { insets.bottom = 0 }
    return insets
  }

  static func resolve(
    container: CGSize,
    insets: EdgeInsets,
    fold: DuoFold,
    aspect: CGFloat?,
    showsControls: Bool,
    typing: Bool
  ) -> DeviceControlLayout {
    let usable = CGRect(
      x: insets.leading,
      y: insets.top,
      width: max(0, container.width - insets.leading - insets.trailing),
      height: max(0, container.height - insets.top - insets.bottom)
    )
    // Immersive playback spans both displays, including a remote Duo
    // folding with this one. Only reserve the second half for visible UI.
    if showsControls || typing, let halves = halves(of: usable, fold: fold) {
      let field = CGRect(
        x: halves.controls.minX,
        y: halves.controls.maxY - fieldHeight,
        width: halves.controls.width,
        height: fieldHeight
      )
      return DeviceControlLayout(
        placement: .half,
        stage: halves.picture.insetBy(dx: 12, dy: 12),
        controls: halves.controls,
        field: field,
        insetsPicture: true
      )
    }

    let field = CGRect(x: usable.minX, y: usable.maxY - fieldHeight, width: usable.width, height: fieldHeight)
    if typing {
      // The field takes the bar's place: with the keyboard up there is no
      // height for both and a picture.
      let stage = CGRect(x: usable.minX, y: usable.minY, width: usable.width, height: max(0, field.minY - usable.minY))
      return DeviceControlLayout(placement: .bottom, stage: stage, controls: .zero, field: field, insetsPicture: true)
    }
    guard showsControls else {
      // Only the handle is confined to the controls side in immersive mode.
      let handleArea = halves(of: usable, fold: fold)?.controls
      return DeviceControlLayout(
        placement: handleArea == nil ? .bottom : .half,
        stage: CGRect(origin: .zero, size: container),
        controls: handleArea ?? .zero,
        field: field,
        insetsPicture: false
      )
    }

    let reserve = barThickness + gap
    let aspect = aspect.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? 0.46

    // The picture already leaves room at its side: the bar stands there, next
    // to the device and not at the far edge, and the picture does not move.
    let whole = LiveStageFit.rect(aspect: aspect, in: usable.size).offsetBy(dx: usable.minX, dy: usable.minY)
    if usable.maxX - whole.maxX >= reserve + gap {
      return DeviceControlLayout(
        placement: .side,
        stage: usable,
        controls: CGRect(x: whole.maxX + gap, y: usable.minY, width: barThickness, height: usable.height),
        field: field,
        insetsPicture: true
      )
    }

    // The bar may stand a little into the home indicator's margin.
    let foot = max(insets.bottom - 8, 10)
    let side = max(insets.trailing, 8)
    let underStage = CGRect(
      x: usable.minX, y: usable.minY,
      width: usable.width,
      height: max(0, container.height - foot - reserve - usable.minY)
    )
    let besideStage = CGRect(
      x: usable.minX, y: usable.minY,
      width: max(0, container.width - side - reserve - usable.minX),
      height: usable.height
    )
    // The bottom wins a near tie, so a small change of shape moves nothing.
    if area(aspect, in: besideStage) > area(aspect, in: underStage) * 1.08 {
      return DeviceControlLayout(
        placement: .side,
        stage: besideStage,
        controls: CGRect(x: besideStage.maxX + gap, y: usable.minY, width: barThickness, height: usable.height),
        field: field,
        insetsPicture: true
      )
    }
    return DeviceControlLayout(
      placement: .bottom,
      stage: underStage,
      controls: CGRect(x: usable.minX, y: underStage.maxY + gap, width: usable.width, height: barThickness),
      field: field,
      insetsPicture: true
    )
  }

  private static func area(_ aspect: CGFloat, in box: CGRect) -> CGFloat {
    let rect = LiveStageFit.rect(aspect: aspect, in: box.size)
    return rect.width * rect.height
  }

  /// The two sides of the fold inside `area`, or nil when the fold does not
  /// divide it. The picture is on the top half or on the leading page.
  private static func halves(of area: CGRect, fold: DuoFold) -> (picture: CGRect, controls: CGRect)? {
    switch fold {
    case .none:
      return nil
    case .stacked(let rect):
      // The keyboard takes most of the lower half, and gives it back slowly.
      // A row still fits, so the picture stays where it is all the time.
      guard rect.minY - area.minY >= minimumHalf, area.maxY - rect.maxY >= fieldHeight else { return nil }
      return (
        CGRect(x: area.minX, y: area.minY, width: area.width, height: rect.minY - area.minY),
        CGRect(x: area.minX, y: rect.maxY, width: area.width, height: area.maxY - rect.maxY)
      )
    case .sideBySide(let rect):
      guard rect.minX - area.minX >= minimumHalf, area.maxX - rect.maxX >= minimumHalf else { return nil }
      return (
        CGRect(x: area.minX, y: area.minY, width: rect.minX - area.minX, height: area.height),
        CGRect(x: rect.maxX, y: area.minY, width: area.maxX - rect.maxX, height: area.height)
      )
    }
  }
}

// MARK: - Drawing

extension DeviceControlLayout {
  /// The picture's corners: a device's when it stands clear of the edges,
  /// square when it fills the display.
  func corners(for picture: CGSize, in presentation: LiveStagePresentation) -> CGFloat {
    insetsPicture ? min(picture.width, picture.height) * 0.08 : presentation.cornerRadius(for: picture)
  }

  func controlsTransition(reduceMotion: Bool) -> AnyTransition {
    guard !reduceMotion else { return .opacity }
    switch placement {
    case .bottom: return .move(edge: .bottom).combined(with: .opacity)
    case .side: return .move(edge: .trailing).combined(with: .opacity)
    case .half: return .opacity
    }
  }
}

/// The one thing on the stage while the controls are hidden: the stage's
/// floating button. It can be dragged and tucked away as on every live view,
/// it wears the orange ring while controlling, and a tap shows the controls.
struct DeviceControlsHandle: View {
  let layout: DeviceControlLayout
  let insets: EdgeInsets
  let presentation: LiveStagePresentation
  /// The whole view's size; the spot is remembered per shape.
  let size: CGSize
  let controlling: Bool
  let aspect: CGFloat?
  let onShow: () -> Void

  var body: some View {
    // Folded, it stays on the controls' half, out of the fold.
    let folded = layout.placement == .half
    let area = folded ? layout.controls : layout.stage
    LiveStageMenuButton(
      container: area.size,
      insets: folded ? EdgeInsets() : insets,
      storageKey: LiveStageButtonSpot.storageKey(presentation: presentation, size: size),
      symbolName: controlling ? "hand.point.up.left.fill" : "ellipsis",
      alert: controlling,
      pictureAspect: folded ? nil : aspect,
      pictureGap: presentation.pictureGap,
      isOpen: Binding(get: { false }, set: { if $0 { onShow() } })
    ) {
      EmptyView()
    }
    .frame(width: area.width, height: area.height)
    .position(x: area.midX, y: area.midY)
    .transition(.opacity)
  }
}

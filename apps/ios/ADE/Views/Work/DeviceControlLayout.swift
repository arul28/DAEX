import CoreGraphics
import SwiftUI

/// Where a device viewer puts the picture, its controls and the keyboard
/// field. The rule: a control never covers the device.
///
/// - In a split pane beside/above chat (`isPane`): the picture fills the pane
///   flush at full height (zero side rail stealing width); a compact opener
///   reveals a floating popover on demand without shrinking or moving the phone.
/// - Expanded on a wide display (Duo flat landscape, Book fold, Laptop fold,
///   iPad): portrait phones sit full-height on the leading side (or top half on
///   a laptop fold) and a labeled Control Center fills the trailing side (or
///   bottom half), keeping the fold band completely clear.
/// - Compact phone / landscape device: a compact bar stands under the picture
///   or at its trailing side, or hides completely to an edge handle.
struct DeviceControlLayout: Equatable {
  enum Placement: Equatable {
    /// A row under the picture.
    case bottom
    /// A column at the picture's trailing side.
    case side
    /// One whole half of a folded display (legacy/AppControl).
    case half
    /// Full-height phone on the leading side (or top on laptop fold) with a
    /// labeled Control Center on the trailing side (or bottom half).
    case controlCenter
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
  /// True when the Control Center sits stacked beneath the picture (laptop fold).
  var stackedControlCenter = false

  /// A 44 pt target and the bar's own edge.
  static let barThickness: CGFloat = 52
  static let fieldHeight: CGFloat = 60
  private static let gap: CGFloat = 10
  private static let controlCenterGap: CGFloat = 16
  private static let minControlCenterWidth: CGFloat = 300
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
    typing: Bool,
    isPane: Bool = false,
    prefersControlCenter: Bool = false
  ) -> DeviceControlLayout {
    let usable = CGRect(
      x: insets.leading,
      y: insets.top,
      width: max(0, container.width - insets.leading - insets.trailing),
      height: max(0, container.height - insets.top - insets.bottom)
    )
    let resolvedAspect = aspect.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? 0.46

    // Beside or above chat: the phone fills the pane flush with zero separate
    // side rail stealing width. Only an active keyboard bar reserves the foot.
    if isPane {
      let field = CGRect(
        x: usable.minX,
        y: max(0, container.height - max(insets.bottom, 6) - fieldHeight),
        width: usable.width,
        height: fieldHeight
      )
      if typing {
        let stage = CGRect(x: 0, y: 0, width: container.width, height: max(0, field.minY - 6))
        return DeviceControlLayout(
          placement: .bottom,
          stage: stage,
          controls: .zero,
          field: field,
          insetsPicture: false
        )
      }
      return DeviceControlLayout(
        placement: .bottom,
        stage: CGRect(origin: .zero, size: container),
        controls: .zero,
        field: field,
        insetsPicture: false
      )
    }

    // Expanded wide / folded Control Center (Duo flat landscape, Book, Laptop, iPad).
    if prefersControlCenter, showsControls || typing {
      if let halves = halves(of: usable, fold: fold), halves.controls.width >= minControlCenterWidth {
        let isStacked = fold.isStacked
        // Fit to the entire page up to the fold. Only the controls need
        // space for the system bars.
        let stageRect = CGRect(
          x: halves.picture.minX, y: 0, width: halves.picture.width,
          height: isStacked ? halves.picture.maxY : container.height
        )
        let field = CGRect(
          x: halves.controls.minX,
          y: halves.controls.maxY - fieldHeight,
          width: halves.controls.width,
          height: fieldHeight
        )
        // On a laptop fold with the software keyboard taking most of the lower
        // half, swap the lower half cleanly to the typing field without moving
        // the picture on the top half. Threshold matches `DeviceControls` (260)
        // so there is no dead zone with neither inline nor floating input.
        if typing, isStacked, halves.controls.height < 260 {
          return DeviceControlLayout(
            placement: .half,
            stage: stageRect,
            controls: .zero,
            field: field,
            insetsPicture: true,
            stackedControlCenter: true
          )
        }
        return DeviceControlLayout(
          placement: .controlCenter,
          stage: stageRect,
          controls: halves.controls,
          field: field,
          insetsPicture: true,
          stackedControlCenter: isStacked
        )
      }

      // Flat wide landscape with a portrait (or near-square) phone: full-height
      // phone on the leading side, compact Control Center + trailing edge rail
      // on the trailing side.
      if fold == .none,
         container.width >= 600,
         container.width > container.height,
         resolvedAspect <= 1.05 {
        let topPad = max(8, min(insets.top, 12))
        let bottomPad = max(8, min(insets.bottom, 12))
        let leadingPad = max(insets.leading, 12)
        let trailingPad = max(insets.trailing, 8)
        let stageHeight = container.height
        let availableWidth = max(0, container.width - leadingPad - trailingPad - controlCenterGap)
        let maxPhoneWidth = max(160, availableWidth - minControlCenterWidth)
        if availableWidth >= 160 + minControlCenterWidth, stageHeight > 0 {
          let idealPhoneWidth = (stageHeight * resolvedAspect).rounded()
          let phoneWidth = min(idealPhoneWidth, maxPhoneWidth)
          let stageRect = CGRect(x: leadingPad, y: 0, width: phoneWidth, height: stageHeight)
          let controlsX = stageRect.maxX + controlCenterGap
          let controlsRect = CGRect(
            x: controlsX,
            y: topPad,
            width: max(0, container.width - trailingPad - controlsX),
            height: max(0, stageHeight - topPad - bottomPad)
          )
          let field = CGRect(
            x: controlsRect.minX,
            y: controlsRect.maxY - fieldHeight,
            width: controlsRect.width,
            height: fieldHeight
          )
          return DeviceControlLayout(
            placement: .controlCenter,
            stage: stageRect,
            controls: controlsRect,
            field: field,
            insetsPicture: true,
            stackedControlCenter: false
          )
        }
      }
    }

    // Legacy folded layout (AppControl or landscape non-controlCenter viewers).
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

    // The picture already leaves room at its side: the bar stands there, next
    // to the device and not at the far edge, and the picture does not move.
    let whole = LiveStageFit.rect(aspect: resolvedAspect, in: usable.size).offsetBy(dx: usable.minX, dy: usable.minY)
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
    if area(resolvedAspect, in: besideStage) > area(resolvedAspect, in: underStage) * 1.08 {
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
  /// The picture's corners: scaled handset corners when it stands clear of the
  /// edges or beside chat, square only when full-bleed on a compact screen.
  func corners(for picture: CGSize, in presentation: LiveStagePresentation) -> CGFloat {
    let shortEdge = min(picture.width, picture.height)
    switch placement {
    case .controlCenter, .half:
      return shortEdge * 0.095
    case .bottom, .side:
      if presentation.isPane { return shortEdge * 0.095 }
      return insetsPicture ? shortEdge * 0.085 : presentation.cornerRadius(for: picture)
    }
  }

  func controlsTransition(reduceMotion: Bool) -> AnyTransition {
    guard !reduceMotion else { return .opacity }
    switch placement {
    case .bottom: return .move(edge: .bottom).combined(with: .opacity)
    case .side: return .move(edge: .trailing).combined(with: .opacity)
    case .half, .controlCenter: return .opacity
    }
  }
}

/// The compact opener while controls are hidden (immersive full-screen or a
/// flush beside-chat pane): a draggable, tuckable glass button that wears the
/// amber ring while controlling. In pane mode it opens a floating popover
/// directly without stealing width from the phone.
struct DeviceControlsHandle<Panel: View>: View {
  let layout: DeviceControlLayout
  let insets: EdgeInsets
  let presentation: LiveStagePresentation
  /// The whole view's size; the spot is remembered per shape.
  let size: CGSize
  let controlling: Bool
  var badge = false
  var defaultY: CGFloat = 0.12
  let aspect: CGFloat?
  @Binding var isOpen: Bool
  @ViewBuilder let panel: () -> Panel

  init(
    layout: DeviceControlLayout,
    insets: EdgeInsets,
    presentation: LiveStagePresentation,
    size: CGSize,
    controlling: Bool,
    badge: Bool = false,
    defaultY: CGFloat = 0.12,
    aspect: CGFloat?,
    isOpen: Binding<Bool>,
    @ViewBuilder panel: @escaping () -> Panel
  ) {
    self.layout = layout
    self.insets = insets
    self.presentation = presentation
    self.size = size
    self.controlling = controlling
    self.badge = badge
    self.defaultY = defaultY
    self.aspect = aspect
    self._isOpen = isOpen
    self.panel = panel
  }

  var body: some View {
    // Folded, it stays on the controls' half, out of the fold.
    let folded = layout.placement == .half || layout.placement == .controlCenter
    let area = folded ? layout.controls : layout.stage
    LiveStageMenuButton(
      container: area.size,
      insets: folded ? EdgeInsets() : insets,
      storageKey: LiveStageButtonSpot.storageKey(presentation: presentation, size: size),
      symbolName: controlling ? "hand.point.up.left.fill" : "ellipsis",
      alert: controlling,
      badge: badge,
      defaultY: defaultY,
      pictureAspect: folded ? nil : aspect,
      pictureGap: 0,
      isOpen: $isOpen,
      panel: panel
    )
    .frame(width: area.width, height: area.height)
    .position(x: area.midX, y: area.midY)
    .transition(.opacity)
  }
}

extension DeviceControlsHandle where Panel == EmptyView {
  /// Backwards-compatible trigger initializer for callers that swap to a bar
  /// instead of opening an inline popover.
  init(
    layout: DeviceControlLayout,
    insets: EdgeInsets,
    presentation: LiveStagePresentation,
    size: CGSize,
    controlling: Bool,
    badge: Bool = false,
    defaultY: CGFloat = 0.12,
    aspect: CGFloat?,
    onShow: @escaping () -> Void
  ) {
    self.init(
      layout: layout,
      insets: insets,
      presentation: presentation,
      size: size,
      controlling: controlling,
      badge: badge,
      defaultY: defaultY,
      aspect: aspect,
      isOpen: Binding(get: { false }, set: { if $0 { onShow() } }),
      panel: { EmptyView() }
    )
  }
}

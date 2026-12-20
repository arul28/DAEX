// swift-tools-version: 5.9

import PackageDescription

// The notch helper: DAEX's peeks and the quick prompt's notch frame, drawn
// natively over the menu bar. Plan: docs/plans/daex-notch.md. With
// `--screen-control-stage-v1` the same binary is the Screen Control's overlay
// and guarded input (docs/features/computer-use/screen-control.md).
let package = Package(
    name: "ADENotchHelper",
    platforms: [
        // Observation and `.spring(duration:bounce:)`. DAEX starts the helper only on macOS 14 and later.
        .macOS(.v14),
    ],
    products: [
        .library(name: "ADENotchHelperCore", targets: ["ADENotchHelperCore"]),
        .executable(name: "ade-notch-helper", targets: ["ADENotchHelper"]),
    ],
    targets: [
        .target(name: "ADENotchHelperCore"),
        .executableTarget(name: "ADENotchHelper", dependencies: ["ADENotchHelperCore"]),
        .testTarget(name: "ADENotchHelperCoreTests", dependencies: ["ADENotchHelperCore"]),
    ]
)

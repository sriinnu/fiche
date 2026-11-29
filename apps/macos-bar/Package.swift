// swift-tools-version: 6.0
//
// FicheBar — native macOS 14+ menu bar companion for Fiche.
// Zero external SwiftPM dependencies; Swift 6 strict concurrency.

import PackageDescription

let package = Package(
    name: "FicheBar",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .library(name: "FicheBarCore", targets: ["FicheBarCore"]),
        .executable(name: "FicheBar", targets: ["FicheBar"]),
    ],
    targets: [
        .target(
            name: "FicheBarCore",
            path: "Sources/FicheBarCore"
        ),
        .executableTarget(
            name: "FicheBar",
            dependencies: ["FicheBarCore"],
            path: "Sources/FicheBar"
        ),
        .testTarget(
            name: "FicheBarCoreTests",
            dependencies: ["FicheBarCore"],
            path: "Tests/FicheBarCoreTests"
        ),
    ]
)

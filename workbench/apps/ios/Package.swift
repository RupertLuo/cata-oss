// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "CataMobile",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "CataMobileCore", targets: ["CataMobileCore"]),
        .library(name: "CataMobileUI", targets: ["CataMobileUI"]),
        .executable(name: "cata-mobile-check", targets: ["CataMobileCheck"]),
        .executable(name: "cata-mobile-preview", targets: ["CataMobilePreview"]),
        .executable(name: "cata-mobile-tests", targets: ["CataMobileCoreTests"]),
    ],
    targets: [
        .target(name: "CataMobileCore"),
        .target(name: "CataMobileUI", dependencies: ["CataMobileCore"]),
        .executableTarget(name: "CataMobileCheck", dependencies: ["CataMobileCore"]),
        .executableTarget(name: "CataMobilePreview", dependencies: ["CataMobileUI"]),
        .executableTarget(name: "CataMobileCoreTests", dependencies: ["CataMobileCore"], path: "Tests/CataMobileCoreTests"),
    ]
)

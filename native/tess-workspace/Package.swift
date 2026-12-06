// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "tess-workspace",
  platforms: [.macOS(.v14)],
  products: [.executable(name: "tess-workspace", targets: ["tess-workspace"])],
  targets: [
    .executableTarget(
      name: "tess-workspace",
      swiftSettings: [.swiftLanguageMode(.v5)]
    )
  ]
)

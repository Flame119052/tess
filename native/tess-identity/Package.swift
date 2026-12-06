// swift-tools-version: 5.9
import Foundation
import PackageDescription

// Command Line Tools keep swift-testing outside the default search paths; Xcode toolchains find it on their own.
// xcode-select falls back to the Command Line Tools when its link points at a missing Xcode.
let commandLineTools = "/Library/Developer/CommandLineTools"
let selectedXcode = (try? FileManager.default.destinationOfSymbolicLink(atPath: "/var/db/xcode_select_link"))
  .flatMap { FileManager.default.fileExists(atPath: $0) ? $0 : nil }
let developerDirectory = ProcessInfo.processInfo.environment["DEVELOPER_DIR"] ?? selectedXcode ?? commandLineTools
let testingFrameworks = "\(commandLineTools)/Library/Developer/Frameworks"
let testingLibraries = "\(commandLineTools)/Library/Developer/usr/lib"
let needsTestingPaths = developerDirectory.hasPrefix(commandLineTools)
  && FileManager.default.fileExists(atPath: "\(testingFrameworks)/Testing.framework")

let package = Package(
  name: "TessIdentity",
  platforms: [.macOS(.v14)],
  products: [.executable(name: "t3-identity", targets: ["t3-identity"])],
  targets: [
    .executableTarget(name: "t3-identity"),
    .testTarget(
      name: "TessIdentityTests",
      dependencies: ["t3-identity"],
      swiftSettings: needsTestingPaths ? [.unsafeFlags(["-F", testingFrameworks])] : [],
      linkerSettings: needsTestingPaths
        ? [.unsafeFlags(["-F", testingFrameworks, "-Xlinker", "-rpath", "-Xlinker", testingFrameworks, "-Xlinker", "-rpath", "-Xlinker", testingLibraries])]
        : []
    ),
  ]
)

import ApplicationServices
import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit

enum WorkspaceEngineError: LocalizedError {
  case noDisplay
  case permission(String)
  case invalidTarget(String)
  case actionFailed(String)
  case missing(String)

  var errorDescription: String? {
    switch self {
    case .noDisplay: return "The isolated virtual display is not active."
    case .permission(let detail), .invalidTarget(let detail), .actionFailed(let detail), .missing(let detail): return detail
    }
  }
}

actor WorkspaceEngine {
  private var display: VirtualDisplay?
  private var realScreen = false
  private var ownedPids = Set<pid_t>()
  private var launchedUrls = Set<URL>()

  private func nowStatus() -> [String: Any] {
    ownedPids = ownedPids.filter { NSRunningApplication(processIdentifier: $0) != nil }
    return [
      "permissions": [
        "screenRecording": CGPreflightScreenCaptureAccess() ? "granted" : "not-determined",
        "accessibility": AXIsProcessTrusted() ? "granted" : "not-determined",
      ],
      "display": display.map {
        [
          "displayId": Int($0.displayID),
          "width": $0.width,
          "height": $0.height,
          "frame": rectDictionary(CGDisplayBounds($0.displayID)),
        ]
      } as Any,
      "mode": realScreen ? "screen" : display == nil ? "idle" : "workspace",
      "ownedPids": ownedPids.map(Int.init).sorted(),
      "windows": realScreen ? allWindows() : ownedPids.sorted().flatMap { cgWindows(pid: $0) },
    ]
  }

  func handle(_ request: [String: Any]) async throws -> [String: Any] {
    guard let type = request["type"] as? String else { throw WorkspaceEngineError.missing("Missing command type.") }
    switch type {
    case "status": return nowStatus()
    case "start": return try await start(request)
    case "start_real": return try startReal()
    case "stop": return await stop()
    case "capture": return try await capture(request)
    case "windows": return ["windows": realScreen ? allWindows() : ownedPids.sorted().flatMap { cgWindows(pid: $0) }]
    case "ax_tree": return try axTree(request)
    case "act": return try await act(request)
    default: throw WorkspaceEngineError.missing("Unknown command type \(type).")
    }
  }

  private func start(_ request: [String: Any]) async throws -> [String: Any] {
    if realScreen { throw WorkspaceEngineError.actionFailed("The helper is already attached to the real screen.") }
    if display != nil { return nowStatus() }
    let width = request["width"] as? Int ?? 1440
    let height = request["height"] as? Int ?? 900
    let serial = UInt32((request["serial"] as? Int) ?? 0x5453)
    display = try VirtualDisplay(name: "Tess Workspace", width: width, height: height, serial: serial)
    return nowStatus()
  }

  private func startReal() throws -> [String: Any] {
    if display != nil { throw WorkspaceEngineError.actionFailed("The helper is already running an isolated workspace.") }
    realScreen = true
    return nowStatus()
  }

  private func stop() async -> [String: Any] {
    let applications = ownedPids.compactMap { NSRunningApplication(processIdentifier: $0) }
    for application in applications { application.terminate() }
    try? await Task.sleep(nanoseconds: 300_000_000)
    for application in applications where !application.isTerminated { application.forceTerminate() }
    display = nil
    realScreen = false
    ownedPids.removeAll()
    launchedUrls.removeAll()
    return ["stopped": true]
  }

  private func requireDisplay() throws -> VirtualDisplay {
    guard let display else { throw WorkspaceEngineError.noDisplay }
    return display
  }

  private func requireOwned(_ pid: pid_t) throws {
    guard ownedPids.contains(pid) else {
      throw WorkspaceEngineError.invalidTarget("Refusing action for pid \(pid): it is not owned by this isolated workspace.")
    }
  }

  private func capture(_ request: [String: Any]) async throws -> [String: Any] {
    let display = realScreen ? nil : try requireDisplay()
    guard CGPreflightScreenCaptureAccess() else {
      throw WorkspaceEngineError.permission("Screen Recording permission is not granted.")
    }
    let content = try await shareableContent()
    let filter: SCContentFilter
    if let windowId = request["windowId"] as? Int {
      guard let window = content.windows.first(where: { $0.windowID == CGWindowID(windowId) }) else {
        throw WorkspaceEngineError.invalidTarget("Window \(windowId) is not capturable in this workspace.")
      }
      if !realScreen {
        guard let owner = window.owningApplication, ownedPids.contains(owner.processID) else {
          throw WorkspaceEngineError.invalidTarget("Refusing capture of window \(windowId): its owner is outside this isolated workspace.")
        }
      }
      filter = SCContentFilter(desktopIndependentWindow: window)
    } else if realScreen {
      guard let scDisplay = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) else {
        throw WorkspaceEngineError.missing("The main display is not visible to ScreenCaptureKit.")
      }
      filter = SCContentFilter(display: scDisplay, excludingWindows: [])
    } else {
      guard let scDisplay = content.displays.first(where: { $0.displayID == display!.displayID }) else {
        throw WorkspaceEngineError.missing("The virtual display is not visible to ScreenCaptureKit.")
      }
      filter = SCContentFilter(display: scDisplay, excludingWindows: [])
    }
    let configuration = SCStreamConfiguration()
    configuration.width = max(1, Int(filter.contentRect.width * CGFloat(filter.pointPixelScale)))
    configuration.height = max(1, Int(filter.contentRect.height * CGFloat(filter.pointPixelScale)))
    configuration.showsCursor = false
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
    guard let bitmap = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
      throw WorkspaceEngineError.actionFailed("Could not encode the capture as PNG.")
    }
    return [
      "image": [
        "mimeType": "image/png",
        "data": bitmap.base64EncodedString(),
        "width": image.width,
        "height": image.height,
      ]
    ]
  }

  private func shareableContent() async throws -> SCShareableContent {
    try await withCheckedThrowingContinuation { continuation in
      SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
        if let content { continuation.resume(returning: content) }
        else { continuation.resume(throwing: error ?? WorkspaceEngineError.missing("ScreenCaptureKit returned no shareable content.")) }
      }
    }
  }

  private func axTree(_ request: [String: Any]) throws -> [String: Any] {
    guard let pidNumber = request["pid"] as? Int else { throw WorkspaceEngineError.missing("ax_tree requires pid.") }
    let pid = pid_t(pidNumber)
    if !realScreen { try requireOwned(pid) }
    guard AXIsProcessTrusted() else { throw WorkspaceEngineError.permission("Accessibility permission is not granted.") }
    let app = AXUIElementCreateApplication(pid)
    return ["tree": axNode(app, path: "0", depth: 0)]
  }

  private func act(_ request: [String: Any]) async throws -> [String: Any] {
    guard let action = request["action"] as? [String: Any], let kind = action["kind"] as? String else {
      throw WorkspaceEngineError.missing("act requires an action kind.")
    }
    switch kind {
    case "launchApp": return try await launchApp(action)
    case "axPress":
      let (pid, ref) = try pidAndRef(action)
      try requireOwned(pid)
      let element = try findElement(pid: pid, path: ref)
      guard AXUIElementPerformAction(element, "AXPress" as CFString) == .success else {
        throw WorkspaceEngineError.actionFailed("AXPress failed for \(ref).")
      }
      return ["ok": true]
    case "axSetValue":
      let (pid, ref) = try pidAndRef(action)
      try requireOwned(pid)
      let element = try findElement(pid: pid, path: ref)
      guard AXUIElementSetAttributeValue(element, "AXValue" as CFString, (action["value"] as? String ?? "") as CFString) == .success else {
        throw WorkspaceEngineError.actionFailed("AXSetValue failed for \(ref).")
      }
      return ["ok": true]
    case "activate":
      let pid = try requirePid(action)
      guard let application = NSRunningApplication(processIdentifier: pid) else {
        throw WorkspaceEngineError.invalidTarget("No running application has pid \(pid).")
      }
      guard application.activate() else {
        throw WorkspaceEngineError.actionFailed("Could not activate pid \(pid).")
      }
      return ["ok": true]
    case "click":
      let pid = try requirePid(action)
      guard let x = number(action["x"]), let y = number(action["y"]) else { throw WorkspaceEngineError.missing("click requires x and y.") }
      if !realScreen { try requirePointInWorkspace(x: x, y: y) }
      try mouseClick(pid: pid, x: x, y: y, button: action["button"] as? String ?? "left", systemWide: realScreen)
      return ["ok": true]
    case "type":
      let pid = try requirePid(action)
      try typeText(pid: pid, text: action["text"] as? String ?? "", systemWide: realScreen)
      return ["ok": true]
    case "key":
      let pid = try requirePid(action)
      try keyPress(pid: pid, key: action["key"] as? String ?? "", modifiers: action["modifiers"] as? [String] ?? [], systemWide: realScreen)
      return ["ok": true]
    case "scroll":
      let pid = try requirePid(action)
      try scroll(pid: pid, deltaX: number(action["deltaX"]) ?? 0, deltaY: number(action["deltaY"]) ?? 0, systemWide: realScreen)
      return ["ok": true]
    default:
      throw WorkspaceEngineError.missing("Unknown native action \(kind).")
    }
  }

  private func launchApp(_ action: [String: Any]) async throws -> [String: Any] {
    let display = try requireDisplay()
    guard AXIsProcessTrusted() else {
      throw WorkspaceEngineError.permission("Accessibility permission is required before an app can be confined to the isolated workspace.")
    }
    let url: URL
    if let path = action["path"] as? String {
      url = URL(fileURLWithPath: path)
    } else if let bundleId = action["bundleId"] as? String,
              let appUrl = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) {
      url = appUrl
    } else {
      throw WorkspaceEngineError.missing("launchApp requires a resolvable bundleId or path.")
    }
    let bundleIdentifier = Bundle(url: url)?.bundleIdentifier
    let preexistingPids = Set(
      bundleIdentifier.map { NSRunningApplication.runningApplications(withBundleIdentifier: $0).map(\.processIdentifier) } ?? [],
    )
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = false
    configuration.createsNewApplicationInstance = true
    let app = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
    let pid = app.processIdentifier
    guard !preexistingPids.contains(pid) else {
      throw WorkspaceEngineError.invalidTarget("Refusing to attach to an application instance that was already running outside the isolated workspace.")
    }
    ownedPids.insert(pid)
    try? await Task.sleep(nanoseconds: 700_000_000)
    let windows = moveOwnedWindowsToWorkspace(pid: pid, display: display)
    return ["pid": Int(pid), "windows": windows]
  }

  private func moveOwnedWindowsToWorkspace(pid: pid_t, display: VirtualDisplay) -> [[String: Any]] {
    let bounds = CGDisplayBounds(display.displayID)
    let app = AXUIElementCreateApplication(pid)
    if let elements = copyAXArray(app, attribute: "AXWindows") {
      for (index, element) in elements.enumerated() {
        let width = min(900, display.width - 80)
        let height = min(700, display.height - 80)
        var point = CGPoint(x: bounds.origin.x + 40 + CGFloat(index * 24), y: bounds.origin.y + 40 + CGFloat(index * 24))
        var size = CGSize(width: width, height: height)
        AXUIElementSetAttributeValue(element, "AXPosition" as CFString, AXValueCreate(.cgPoint, &point) as CFTypeRef)
        AXUIElementSetAttributeValue(element, "AXSize" as CFString, AXValueCreate(.cgSize, &size) as CFTypeRef)
      }
    }
    return cgWindows(pid: pid)
  }

  private func cgWindows(pid: pid_t) -> [[String: Any]] {
    guard let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] else { return [] }
    return list.compactMap { entry in
      guard (entry[kCGWindowOwnerPID as String] as? Int) == Int(pid),
            let id = entry[kCGWindowNumber as String] as? Int else { return nil }
      let bounds = entry[kCGWindowBounds as String] as? [String: Any] ?? [:]
      return [
        "windowId": id,
        "pid": Int(pid),
        "appName": entry[kCGWindowOwnerName as String] as? String ?? "",
        "title": entry[kCGWindowName as String] as? String ?? "",
        "frame": [
          "x": bounds["X"] as? Int ?? 0,
          "y": bounds["Y"] as? Int ?? 0,
          "width": bounds["Width"] as? Int ?? 0,
          "height": bounds["Height"] as? Int ?? 0,
        ],
      ]
    }
  }

  private func allWindows() -> [[String: Any]] {
    guard let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] else { return [] }
    return list.compactMap { entry in
      guard let pid = entry[kCGWindowOwnerPID as String] as? Int,
            let id = entry[kCGWindowNumber as String] as? Int,
            (entry[kCGWindowLayer as String] as? Int ?? 0) == 0 else { return nil }
      let bounds = entry[kCGWindowBounds as String] as? [String: Any] ?? [:]
      return [
        "windowId": id,
        "pid": pid,
        "appName": entry[kCGWindowOwnerName as String] as? String ?? "",
        "title": entry[kCGWindowName as String] as? String ?? "",
        "frame": [
          "x": bounds["X"] as? Int ?? 0,
          "y": bounds["Y"] as? Int ?? 0,
          "width": bounds["Width"] as? Int ?? 0,
          "height": bounds["Height"] as? Int ?? 0,
        ],
      ]
    }
  }

  private func pidAndRef(_ action: [String: Any]) throws -> (pid_t, String) {
    guard let pidValue = action["pid"] as? Int, let ref = action["ref"] as? String else {
      throw WorkspaceEngineError.missing("Accessibility action requires pid and ref.")
    }
    return (pid_t(pidValue), ref)
  }

  private func requirePid(_ action: [String: Any]) throws -> pid_t {
    guard let pidValue = action["pid"] as? Int else { throw WorkspaceEngineError.missing("Action requires pid.") }
    let pid = pid_t(pidValue)
    if !realScreen { try requireOwned(pid) }
    return pid
  }

  private func requirePointInWorkspace(x: Double, y: Double) throws {
    let display = try requireDisplay()
    let bounds = CGDisplayBounds(display.displayID)
    guard bounds.contains(CGPoint(x: x, y: y)) else {
      throw WorkspaceEngineError.invalidTarget("Point (\(x), \(y)) is outside the isolated virtual display.")
    }
  }

  private func findElement(pid: pid_t, path: String) throws -> AXUIElement {
    var element: AXUIElement = AXUIElementCreateApplication(pid)
    let components = path.split(separator: "/").map(String.init).dropFirst()
    for component in components {
      guard let index = Int(component), let children = copyAXArray(element, attribute: "AXChildren"), children.indices.contains(index) else {
        throw WorkspaceEngineError.invalidTarget("Accessibility ref \(path) no longer exists.")
      }
      element = children[index]
    }
    return element
  }

  private func axNode(_ element: AXUIElement, path: String, depth: Int) -> [String: Any] {
    var node: [String: Any] = ["ref": path]
    if let role = copyAXValue(element, attribute: "AXRole") as? String { node["role"] = role }
    if let title = copyAXValue(element, attribute: "AXTitle") as? String { node["title"] = String(title.prefix(200)) }
    if let value = copyAXValue(element, attribute: "AXValue") {
      if let text = value as? String { node["value"] = String(text.prefix(500)) }
      else if let number = value as? NSNumber { node["value"] = number }
    }
    if let description = copyAXValue(element, attribute: "AXDescription") as? String { node["description"] = String(description.prefix(200)) }
    if let position = copyAXPoint(element, attribute: "AXPosition"), let size = copyAXSize(element, attribute: "AXSize") {
      node["frame"] = ["x": position.x, "y": position.y, "width": size.width, "height": size.height]
    }
    var actions: [String] = []
    var actionNames: CFArray?
    if AXUIElementCopyActionNames(element, &actionNames) == .success, let names = actionNames as? [String] {
      actions = names
    }
    if !actions.isEmpty { node["actions"] = actions }
    guard depth < 6, let children = copyAXArray(element, attribute: "AXChildren")?.prefix(80) else { return node }
    node["children"] = children.enumerated().map { index, child in
      axNode(child, path: "\(path)/\(index)", depth: depth + 1)
    }
    return node
  }

  private func copyAXValue(_ element: AXUIElement, attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
    return value
  }

  private func copyAXArray(_ element: AXUIElement, attribute: String) -> [AXUIElement]? {
    copyAXValue(element, attribute: attribute) as? [AXUIElement]
  }

  private func copyAXPoint(_ element: AXUIElement, attribute: String) -> CGPoint? {
    guard let value = copyAXValue(element, attribute: attribute) else { return nil }
    var point = CGPoint.zero
    return AXValueGetValue(value as! AXValue, .cgPoint, &point) ? point : nil
  }

  private func copyAXSize(_ element: AXUIElement, attribute: String) -> CGSize? {
    guard let value = copyAXValue(element, attribute: attribute) else { return nil }
    var size = CGSize.zero
    return AXValueGetValue(value as! AXValue, .cgSize, &size) ? size : nil
  }

  private func mouseClick(pid: pid_t, x: Double, y: Double, button: String, systemWide: Bool = false) throws {
    let point = CGPoint(x: x, y: y)
    let mouseButton: CGMouseButton = button == "right" ? .right : button == "middle" ? .center : .left
    let downType: CGEventType = mouseButton == .left ? .leftMouseDown : mouseButton == .right ? .rightMouseDown : .otherMouseDown
    let upType: CGEventType = mouseButton == .left ? .leftMouseUp : mouseButton == .right ? .rightMouseUp : .otherMouseUp
    guard let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: point, mouseButton: mouseButton),
          let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: point, mouseButton: mouseButton) else {
      throw WorkspaceEngineError.actionFailed("Could not create mouse events.")
    }
    if systemWide {
      down.post(tap: .cghidEventTap)
      up.post(tap: .cghidEventTap)
    } else {
      down.postToPid(pid)
      up.postToPid(pid)
    }
  }

  private func keyCode(_ key: String) -> CGKeyCode? {
    let table: [String: Int] = [
      "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "escape": 53,
      "left": 123, "right": 124, "down": 125, "up": 126,
      "a": 0, "b": 11, "c": 8, "d": 2, "e": 14, "f": 3, "g": 5, "h": 4, "i": 34, "j": 38,
      "k": 40, "l": 37, "m": 46, "n": 45, "o": 31, "p": 35, "q": 12, "r": 15, "s": 1, "t": 17,
      "u": 32, "v": 9, "w": 13, "x": 7, "y": 16, "z": 6,
      "0": 29, "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26, "8": 28, "9": 25,
    ]
    return table[key.lowercased()].map(CGKeyCode.init)
  }

  private func flags(_ modifiers: [String]) -> CGEventFlags {
    var flags: CGEventFlags = []
    for modifier in modifiers {
      switch modifier {
      case "Shift": flags.insert(.maskShift)
      case "Control": flags.insert(.maskControl)
      case "Alt": flags.insert(.maskAlternate)
      case "Meta": flags.insert(.maskCommand)
      default: break
      }
    }
    return flags
  }

  private func typeText(pid: pid_t, text: String, systemWide: Bool = false) throws {
    for scalar in text.unicodeScalars {
      guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
            let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else { continue }
      var utf16 = Array(String(scalar).utf16)
      down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
      up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
      if systemWide {
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
      } else {
        down.postToPid(pid)
        up.postToPid(pid)
      }
    }
  }

  private func keyPress(pid: pid_t, key: String, modifiers: [String], systemWide: Bool = false) throws {
    if key.count == 1, let character = key.first, character.isLetter || character.isNumber || character == " " {
      if modifiers.isEmpty {
        try typeText(pid: pid, text: key, systemWide: systemWide)
        return
      }
    }
    guard let code = keyCode(key) else { throw WorkspaceEngineError.missing("Unsupported key \(key).") }
    let eventFlags = flags(modifiers)
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else {
      throw WorkspaceEngineError.actionFailed("Could not create key events.")
    }
    down.flags = eventFlags
    up.flags = eventFlags
    if systemWide {
      down.post(tap: .cghidEventTap)
      up.post(tap: .cghidEventTap)
    } else {
      down.postToPid(pid)
      up.postToPid(pid)
    }
  }

  private func scroll(pid: pid_t, deltaX: Double, deltaY: Double, systemWide: Bool = false) throws {
    guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(deltaY), wheel2: Int32(deltaX), wheel3: 0) else {
      throw WorkspaceEngineError.actionFailed("Could not create scroll event.")
    }
    if systemWide { event.post(tap: .cghidEventTap) } else { event.postToPid(pid) }
  }
}

func rectDictionary(_ rect: CGRect) -> [String: Any] {
  ["x": rect.origin.x, "y": rect.origin.y, "width": Int(rect.width), "height": Int(rect.height)]
}

func number(_ value: Any?) -> Double? {
  if let number = value as? NSNumber { return number.doubleValue }
  if let double = value as? Double { return double }
  if let int = value as? Int { return Double(int) }
  return nil
}

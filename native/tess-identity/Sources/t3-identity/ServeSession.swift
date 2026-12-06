import Foundation

typealias JSONObject = [String: Any]

/// JSON-lines protocol behind `t3-identity serve`. Camera commands run one at a time in a cancellable task,
/// so `cancel` closes the camera without killing the warm model; every other command answers inline.
final class ServeSession: @unchecked Sendable {
  static let cameraCommands: Set<String> = ["enroll", "verify"]

  private let execute: (String, JSONObject) async -> JSONObject
  private let write: (JSONObject) -> Void
  private let lock = NSLock()
  private var active: (token: UUID, task: Task<Void, Never>)?

  init(execute: @escaping (String, JSONObject) async -> JSONObject, write: @escaping (JSONObject) -> Void) {
    self.execute = execute
    self.write = write
  }

  /// Handles one line and returns true when the session should end.
  func handle(_ line: String) async -> Bool {
    guard let data = line.data(using: .utf8),
      let object = (try? JSONSerialization.jsonObject(with: data)) as? JSONObject
    else {
      write(["ok": false, "code": "invalid_json"])
      return false
    }
    let id = object["id"]
    let write = self.write
    let reply: (JSONObject) -> Void = { response in
      var response = response
      if let id { response["id"] = id }
      write(response)
    }
    guard let command = object["command"] as? String, !command.isEmpty else {
      reply(["ok": false, "code": "invalid_command"])
      return false
    }
    switch command {
    case "quit":
      await cancelCamera()
      reply(["ok": true])
      return true
    case "cancel":
      reply(["ok": true, "cancelled": await cancelCamera()])
      return false
    case _ where Self.cameraCommands.contains(command):
      if !startCamera(command: command, object: object, reply: reply) { reply(["ok": false, "code": "busy"]) }
      return false
    default:
      reply(await execute(command, object))
      return false
    }
  }

  private func startCamera(command: String, object: JSONObject, reply: @escaping (JSONObject) -> Void) -> Bool {
    let execute = self.execute
    return lock.withLock {
      guard active == nil else { return false }
      let token = UUID()
      active = (token, Task { [weak self] in
        let response = await execute(command, object)
        self?.finish(token)
        reply(response)
      })
      return true
    }
  }

  private func finish(_ token: UUID) {
    lock.withLock { if active?.token == token { active = nil } }
  }

  private var activeTask: Task<Void, Never>? { lock.withLock { active?.task } }

  /// Cancels the running camera command, waits for its camera to close, and reports whether one was running.
  @discardableResult
  func cancelCamera() async -> Bool {
    guard let task = activeTask else { return false }
    task.cancel()
    await task.value
    return true
  }

  func waitForIdle() async {
    await activeTask?.value
  }
}

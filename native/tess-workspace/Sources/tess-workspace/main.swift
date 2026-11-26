import Foundation

func write(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data([0x0a]))
  fflush(stdout)
}

func response(_ request: [String: Any], result: Result<[String: Any], Error>) {
  var object: [String: Any] = ["id": request["id"] ?? NSNull()]
  switch result {
  case .success(let value):
    object["ok"] = true
    object["result"] = value
  case .failure(let error):
    object["ok"] = false
    object["error"] = [
      "message": error.localizedDescription,
      "type": String(describing: type(of: error)),
    ]
  }
  write(object)
}

@main
enum TessWorkspaceMain {
  static func main() async {
    let engine = WorkspaceEngine()
    write(["type": "ready"])

    while let line = readLine(strippingNewline: true) {
      guard !line.isEmpty,
            let data = line.data(using: .utf8),
            let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      else {
        write(["id": NSNull(), "ok": false, "error": ["message": "Malformed JSON request.", "type": "protocol"]])
        continue
      }
      do {
        let result = try await engine.handle(request)
        response(request, result: .success(result))
      } catch {
        response(request, result: .failure(error))
      }
    }

    _ = try? await engine.handle(["type": "stop"])
  }
}

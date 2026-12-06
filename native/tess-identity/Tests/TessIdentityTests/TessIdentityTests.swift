import CoreGraphics
import CoreVideo
import Foundation
import Testing
@testable import t3_identity

func makeBuffer(width: Int, height: Int, format: OSType = kCVPixelFormatType_32BGRA) throws -> CVPixelBuffer {
  var buffer: CVPixelBuffer?
  let attributes = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
  CVPixelBufferCreate(kCFAllocatorDefault, width, height, format, attributes, &buffer)
  return try #require(buffer)
}

func withPixels<T>(_ buffer: CVPixelBuffer, _ body: (UnsafeMutableRawPointer, Int) throws -> T) rethrows -> T {
  CVPixelBufferLockBaseAddress(buffer, [])
  defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
  return try body(CVPixelBufferGetBaseAddress(buffer)!, CVPixelBufferGetBytesPerRow(buffer))
}

func unitVector(_ dimension: Int, angle: Double, axis: Int = 1) -> [Double] {
  var vector = Array(repeating: 0.0, count: dimension)
  vector[0] = cos(angle)
  vector[axis] = sin(angle)
  return vector
}

/// Frontal landmarks in bottom-left pixel space, with an optional 3D nose offset to mimic yaw/pitch parallax.
func frontalLandmarks(center: Point2D = Point2D(x: 320, y: 240), scale: Double = 2, noseShift: Point2D = Point2D(x: 0, y: 0)) -> FaceLandmarkPoints {
  let points = arcFaceTemplateBottomLeft.map { Point2D(x: center.x + ($0.x - 56) * scale, y: center.y + ($0.y - 56) * scale) }
  return FaceLandmarkPoints(
    leftEye: points[0],
    rightEye: points[1],
    noseTip: points[2] + noseShift * scale,
    leftMouth: points[3],
    rightMouth: points[4]
  )
}

func affine(_ landmarks: FaceLandmarkPoints, a: Double, b: Double, c: Double, d: Double, tx: Double, ty: Double) -> FaceLandmarkPoints {
  func map(_ p: Point2D) -> Point2D { Point2D(x: a * p.x + b * p.y + tx, y: c * p.x + d * p.y + ty) }
  return FaceLandmarkPoints(
    leftEye: map(landmarks.leftEye),
    rightEye: map(landmarks.rightEye),
    noseTip: map(landmarks.noseTip),
    leftMouth: map(landmarks.leftMouth),
    rightMouth: map(landmarks.rightMouth)
  )
}

struct SeededGenerator: RandomNumberGenerator {
  var state: UInt64
  mutating func next() -> UInt64 {
    state = state &* 6364136223846793005 &+ 1442695040888963407
    return state
  }
}

@Suite struct ServeProtocolTests {
  final class Output: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [JSONObject] = []
    func append(_ object: JSONObject) { lock.withLock { storage.append(object) } }
    var lines: [JSONObject] { lock.withLock { storage } }
  }

  @Test func echoesIdsAndRejectsBadInput() async {
    let output = Output()
    let session = ServeSession(execute: { command, _ in ["ok": true, "echo": command] }, write: output.append)
    #expect(await session.handle(#"{"id":"abc","command":"status"}"#) == false)
    #expect(await session.handle("not json") == false)
    #expect(await session.handle(#"{"id":1}"#) == false)
    let lines = output.lines
    #expect(lines[0]["id"] as? String == "abc")
    #expect(lines[0]["echo"] as? String == "status")
    #expect(lines[1]["code"] as? String == "invalid_json")
    #expect(lines[2]["code"] as? String == "invalid_command")
    #expect(lines[2]["id"] as? Int == 1)
  }

  @Test func quitEndsTheSession() async {
    let output = Output()
    let session = ServeSession(execute: { _, _ in ["ok": true] }, write: output.append)
    #expect(await session.handle(#"{"command":"quit","id":7}"#))
    #expect(output.lines.first?["id"] as? Int == 7)
  }

  @Test func cameraCommandsAreExclusiveAndCancelKeepsTheDaemonAlive() async {
    let output = Output()
    let session = ServeSession(
      execute: { command, _ in
        guard command == "verify" else { return ["ok": true, "status": "warm"] }
        try? await Task.sleep(nanoseconds: 10_000_000_000)
        return Task.isCancelled ? ["ok": true, "verified": false, "reason": "cancelled"] : ["ok": true, "verified": true]
      },
      write: output.append
    )
    #expect(await session.handle(#"{"id":"v1","command":"verify"}"#) == false)
    #expect(await session.handle(#"{"id":"v2","command":"verify"}"#) == false)
    #expect(await session.handle(#"{"id":"s1","command":"status"}"#) == false)
    #expect(await session.handle(#"{"id":"c1","command":"cancel"}"#) == false)
    #expect(await session.handle(#"{"id":"s2","command":"status"}"#) == false)
    let byId = Dictionary(uniqueKeysWithValues: output.lines.compactMap { line in (line["id"] as? String).map { ($0, line) } })
    #expect(byId["v2"]?["code"] as? String == "busy")
    #expect(byId["s1"]?["status"] as? String == "warm")
    #expect(byId["v1"]?["reason"] as? String == "cancelled")
    #expect(byId["c1"]?["cancelled"] as? Bool == true)
    #expect(byId["s2"]?["ok"] as? Bool == true)
    #expect(await session.handle(#"{"id":"c2","command":"cancel"}"#) == false)
    #expect(output.lines.last?["cancelled"] as? Bool == false)
  }
}

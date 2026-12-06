import CoreImage
import CoreVideo
import Foundation
import Vision

struct CommandInput {
  var object: JSONObject
  var stateDir: String? { object["stateDir"] as? String }
  var modelPath: String? { object["modelPath"] as? String }
  var threshold: Double { (object["threshold"] as? NSNumber)?.doubleValue ?? 0.68 }
  var allowTouchIdFallback: Bool { (object["allowTouchIdFallback"] as? NSNumber)?.boolValue ?? true }
  var preferTouchId: Bool { (object["preferTouchId"] as? NSNumber)?.boolValue ?? false }
  var timeoutSeconds: Double { max(2, ((object["timeoutMs"] as? NSNumber)?.doubleValue ?? 20_000) / 1000) }
  var challenge: IdentityChallenge { (object["challenge"] as? String).flatMap(IdentityChallenge.init) ?? .none }
}

private let outputLock = NSLock()

func writeJSON(_ object: JSONObject) {
  guard var data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return }
  data.append(10)
  outputLock.lock()
  FileHandle.standardOutput.write(data)
  outputLock.unlock()
}

/// Owns the warm model. In `serve` mode it is loaded once and reused by every request.
final class IdentityCommandProcessor: @unchecked Sendable {
  let store: IdentityStore
  private let lock = NSLock()
  private var cached: (key: String, analyzer: FrameAnalyzer)?

  init(store: IdentityStore = IdentityStore()) {
    self.store = store
  }

  func analyzer(input: CommandInput) throws -> FrameAnalyzer {
    let key = "\(input.modelPath ?? "")|\(input.stateDir ?? "")"
    lock.lock()
    defer { lock.unlock() }
    if let cached, cached.key == key { return cached.analyzer }
    let analyzer = FrameAnalyzer(embedder: try CoreMLFaceEmbedder(modelPath: input.modelPath, stateDir: input.stateDir))
    cached = (key, analyzer)
    return analyzer
  }

  func statusObject(input: CommandInput) -> JSONObject {
    [
      "enrolled": store.isEnrolled,
      "cameraPermission": cameraPermissionString(),
      "cameraAvailable": cameraAvailable(),
      "touchIdAvailable": LocalAuthenticationSupport.ownerAuthenticationAvailable(),
      "modelAvailable": (try? analyzer(input: input)) != nil,
    ]
  }
}

func failure(_ code: String) -> JSONObject { ["ok": false, "code": code] }

func verificationFailure(_ reason: String, confidence: Double? = nil) -> JSONObject {
  var object: JSONObject = ["ok": true, "verified": false, "reason": reason]
  if let confidence { object["confidence"] = max(0, min(1, confidence)) }
  return object
}

func touchIdVerify(faceReason: String? = nil) async -> JSONObject {
  let approved = await LocalAuthenticationSupport.authenticateOwner(reason: "Approve the sensitive action shown in T3 Code")
  var object: JSONObject = approved
    ? ["ok": true, "verified": true, "method": "touchid", "confidence": 1.0]
    : verificationFailure("cancelled")
  if let faceReason { object["faceReason"] = faceReason }
  return object
}

func enroll(input: CommandInput, processor: IdentityCommandProcessor) async -> (JSONObject, Int32) {
  guard !["denied", "restricted"].contains(cameraPermissionString()) else { return (failure("camera_denied"), 1) }
  do {
    let analyzer = try processor.analyzer(input: input)
    switch try await captureEnrollment(analyzer: analyzer, timeoutSeconds: input.timeoutSeconds) {
    case .failed(let code):
      return (failure(code), 1)
    case .enrolled(let profile):
      guard processor.store.saveProfile(profile) else { return (failure("storage_failed"), 1) }
      return (["ok": true, "enrolled": true, "status": processor.statusObject(input: input)], 0)
    }
  } catch is CancellationError {
    return (failure("cancelled"), 1)
  } catch FaceEmbedderError.modelMissing {
    return (failure("model_missing"), 1)
  } catch is FaceEmbedderError {
    return (failure("model_invalid"), 1)
  } catch CameraCaptureError.denied {
    return (failure("camera_denied"), 1)
  } catch {
    return (failure("camera_unavailable"), 1)
  }
}

/// Liveness-class failures escalate to Touch ID: the face matched, so only the owner can finish, and a photo or replay cannot.
let touchIdEscalationReasons: Set<String> = ["liveness_failed", "challenge_failed", "replay_detected"]

func verify(input: CommandInput, processor: IdentityCommandProcessor) async -> JSONObject {
  if input.preferTouchId && input.allowTouchIdFallback { return await touchIdVerify() }
  guard let profile = processor.store.loadProfile() else { return verificationFailure("not_enrolled") }
  func fallback(_ reason: String) async -> JSONObject {
    input.allowTouchIdFallback ? await touchIdVerify(faceReason: reason) : verificationFailure(reason)
  }
  do {
    let analyzer = try processor.analyzer(input: input)
    let decision = try await captureVerification(
      analyzer: analyzer,
      profile: profile,
      threshold: input.threshold,
      challenge: input.challenge,
      timeoutSeconds: input.timeoutSeconds
    )
    switch decision {
    case .verified(let confidence):
      return ["ok": true, "verified": true, "method": "face", "confidence": max(0, min(1, confidence))]
    case .rejected(let reason, let confidence):
      if touchIdEscalationReasons.contains(reason) { return await fallback(reason) }
      return verificationFailure(reason, confidence: confidence)
    }
  } catch is CancellationError {
    return verificationFailure("cancelled")
  } catch is FaceEmbedderError {
    return await fallback("model_missing")
  } catch CameraCaptureError.denied {
    return await fallback("camera_denied")
  } catch {
    return await fallback("no_face")
  }
}

private func percentile(_ values: [Double], _ fraction: Double) -> Double {
  let sorted = values.sorted()
  guard !sorted.isEmpty else { return 0 }
  return sorted[min(sorted.count - 1, Int((Double(sorted.count - 1) * fraction).rounded()))]
}

private func timed(_ iterations: Int, _ body: () throws -> Void) rethrows -> JSONObject {
  var samples: [Double] = []
  for _ in 0..<iterations {
    let start = DispatchTime.now()
    try body()
    samples.append(Double(DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000)
  }
  return ["p50": percentile(samples, 0.5), "p95": percentile(samples, 0.95)]
}

/// Camera-free latency benchmark on a synthetic 640×480 frame: model load, warm-up, alignment, embedding, mirror TTA, Vision, and attack checks.
func bench(input: CommandInput) -> (JSONObject, Int32) {
  do {
    let iterations = max(5, (input.object["iterations"] as? NSNumber)?.intValue ?? 40)
    let embedder = try CoreMLFaceEmbedder(modelPath: input.modelPath, stateDir: input.stateDir)
    var frame: CVPixelBuffer?
    CVPixelBufferCreate(kCFAllocatorDefault, 640, 480, kCVPixelFormatType_32BGRA, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &frame)
    guard let frame else { return (failure("bench_failed"), 1) }
    CVPixelBufferLockBaseAddress(frame, [])
    if let base = CVPixelBufferGetBaseAddress(frame) {
      let rowBytes = CVPixelBufferGetBytesPerRow(frame)
      for y in 0..<480 {
        for x in 0..<640 {
          let pixel = base.advanced(by: y * rowBytes + x * 4)
          pixel.storeBytes(of: UInt8((x * 7 + y * 3) & 0xff), as: UInt8.self)
          pixel.advanced(by: 1).storeBytes(of: UInt8((x ^ y) & 0xff), as: UInt8.self)
          pixel.advanced(by: 2).storeBytes(of: UInt8((x * y / 97) & 0xff), as: UInt8.self)
          pixel.advanced(by: 3).storeBytes(of: 255, as: UInt8.self)
        }
      }
    }
    CVPixelBufferUnlockBaseAddress(frame, [])
    let mapped = arcFaceTemplateBottomLeft.map { Point2D(x: 200 + $0.x * 2.2, y: 120 + $0.y * 2.2) }
    let landmarks = FaceLandmarkPoints(leftEye: mapped[0], rightEye: mapped[1], noseTip: mapped[2], leftMouth: mapped[3], rightMouth: mapped[4])
    let face = try embedder.alignedFace(from: frame, landmarks: landmarks)
    let first = try embedder.embed(face)
    let second = try embedder.embed(face)
    let landmarksRequest = VNDetectFaceLandmarksRequest()
    landmarksRequest.revision = VNDetectFaceLandmarksRequestRevision3
    let qualityRequest = VNDetectFaceCaptureQualityRequest()
    return ([
      "ok": true,
      "model": embedder.modelPath,
      "contract": embedder.contract.summary,
      "loadMs": embedder.loadMilliseconds,
      "warmupMs": embedder.warmupMilliseconds,
      "alignMs": try timed(iterations) { _ = try embedder.alignedFace(from: frame, landmarks: landmarks) },
      "embedMs": try timed(iterations) { _ = try embedder.embed(face) },
      "flipAveragedMs": try timed(iterations) { _ = try embedder.embedFlipAveraged(face) },
      "visionMs": try timed(iterations) {
        try VNImageRequestHandler(cvPixelBuffer: frame, orientation: .up).perform([landmarksRequest, qualityRequest])
      },
      "presentationMs": timed(iterations) { _ = embedder.presentationSignals(face) },
      "repeatSimilarity": cosineSimilarity(first, second),
      "embeddingDimension": first.count,
    ], 0)
  } catch FaceEmbedderError.modelMissing {
    return (failure("model_missing"), 1)
  } catch {
    return (failure("bench_failed"), 1)
  }
}

func executeCommand(_ command: String, input: CommandInput, processor: IdentityCommandProcessor) async -> (object: JSONObject, code: Int32) {
  switch command {
  case "status":
    return (["ok": true, "status": processor.statusObject(input: input)], 0)
  case "reset":
    return (["ok": true, "reset": processor.store.reset(), "status": processor.statusObject(input: input)], 0)
  case "enroll":
    return await enroll(input: input, processor: processor)
  case "verify":
    return (await verify(input: input, processor: processor), 0)
  case "bench":
    return bench(input: input)
  default:
    return (["ok": false, "code": "invalid_command"], 2)
  }
}

func runServe() async -> Int32 {
  let processor = IdentityCommandProcessor()
  let session = ServeSession(
    execute: { command, object in await executeCommand(command, input: CommandInput(object: object), processor: processor).object },
    write: writeJSON
  )
  do {
    for try await line in FileHandle.standardInput.bytes.lines {
      if await session.handle(line) { return 0 }
    }
  } catch {}
  await session.cancelCamera()
  return 0
}

func run() async -> Int32 {
  guard CommandLine.arguments.count == 2 else {
    writeJSON(["ok": false, "code": "invalid_command"])
    return 2
  }
  let command = CommandLine.arguments[1]
  if command == "serve" { return await runServe() }
  let data = FileHandle.standardInput.readDataToEndOfFile()
  let object = (try? JSONSerialization.jsonObject(with: data)) as? JSONObject ?? [:]
  let result = await executeCommand(command, input: CommandInput(object: object), processor: IdentityCommandProcessor())
  writeJSON(result.object)
  return result.code
}

Task {
  let code = await run()
  exit(code)
}
dispatchMain()

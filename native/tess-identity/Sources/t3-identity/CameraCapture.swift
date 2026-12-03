@preconcurrency import AVFoundation
import CoreMedia
import CoreVideo
import Foundation

enum CameraCaptureError: Error {
  case denied
  case unavailable
}

func cameraPermissionString() -> String {
  switch AVCaptureDevice.authorizationStatus(for: .video) {
  case .notDetermined: return "not_determined"
  case .authorized: return "authorized"
  case .denied: return "denied"
  case .restricted: return "restricted"
  @unknown default: return "unknown"
  }
}

private func discoverCameras() -> [AVCaptureDevice] {
  AVCaptureDevice.DiscoverySession(
    deviceTypes: [.builtInWideAngleCamera, .external],
    mediaType: .video,
    position: .unspecified
  ).devices
}

func cameraAvailable() -> Bool { !discoverCameras().isEmpty }

/// The capture session exists only inside one enroll/verify request; `stop()` runs from a `defer`, so the camera LED is off whenever the helper is idle.
/// Frames are delivered newest-only, so slow analysis never queues stale frames or starves the capture pool.
final class CameraCapture: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
  private let queue = DispatchQueue(label: "t3-identity.camera", qos: .userInitiated)
  private var session: AVCaptureSession?
  let frames: AsyncStream<CMSampleBuffer>
  private let continuation: AsyncStream<CMSampleBuffer>.Continuation

  override init() {
    (frames, continuation) = AsyncStream.makeStream(of: CMSampleBuffer.self, bufferingPolicy: .bufferingNewest(1))
    super.init()
  }

  static func ensureAuthorized() async throws {
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized: return
    case .notDetermined:
      guard await AVCaptureDevice.requestAccess(for: .video) else { throw CameraCaptureError.denied }
    default:
      throw CameraCaptureError.denied
    }
  }

  func start(timeoutSeconds: Double) async throws {
    try await Self.ensureAuthorized()
    let cameras = discoverCameras()
    guard let device = cameras.first(where: { $0.position == .front }) ?? cameras.first else {
      throw CameraCaptureError.unavailable
    }
    let session = AVCaptureSession()
    session.sessionPreset = session.canSetSessionPreset(.vga640x480) ? .vga640x480 : .medium
    let input = try AVCaptureDeviceInput(device: device)
    guard session.canAddInput(input) else { throw CameraCaptureError.unavailable }
    session.addInput(input)
    let output = AVCaptureVideoDataOutput()
    output.alwaysDiscardsLateVideoFrames = true
    output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
    output.setSampleBufferDelegate(self, queue: queue)
    guard session.canAddOutput(output) else { throw CameraCaptureError.unavailable }
    session.addOutput(output)
    self.session = session
    await withCheckedContinuation { (resume: CheckedContinuation<Void, Never>) in
      queue.async {
        session.startRunning()
        resume.resume()
      }
    }
    let continuation = self.continuation
    queue.asyncAfter(deadline: .now() + timeoutSeconds) { continuation.finish() }
  }

  func stop() {
    let session = self.session
    self.session = nil
    session?.stopRunning()
    continuation.finish()
  }

  func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
    continuation.yield(sampleBuffer)
  }
}

private func frameTimestamp(_ buffer: CMSampleBuffer) -> TimeInterval {
  let seconds = CMSampleBufferGetPresentationTimeStamp(buffer).seconds
  return seconds.isFinite ? seconds : ProcessInfo.processInfo.systemUptime
}

func captureEnrollment(analyzer: FrameAnalyzer, timeoutSeconds: Double) async throws -> EnrollmentOutcome {
  let camera = CameraCapture()
  defer { camera.stop() }
  try await camera.start(timeoutSeconds: timeoutSeconds)
  var session = EnrollmentSession()
  for await buffer in camera.frames {
    guard let pixelBuffer = CMSampleBufferGetImageBuffer(buffer) else { continue }
    let analysis = analyzer.analyze(pixelBuffer, timestamp: frameTimestamp(buffer), flipAveraged: true)
    if session.ingest(analysis.observation) { break }
  }
  try Task.checkCancellation()
  return session.finish()
}

func captureVerification(
  analyzer: FrameAnalyzer,
  profile: OwnerFaceProfile,
  threshold: Double,
  challenge: IdentityChallenge,
  timeoutSeconds: Double
) async throws -> VerificationDecision {
  let camera = CameraCapture()
  defer { camera.stop() }
  try await camera.start(timeoutSeconds: timeoutSeconds)
  var session = VerificationSession(profile: profile, baseThreshold: threshold, challenge: challenge)
  for await buffer in camera.frames {
    guard let pixelBuffer = CMSampleBufferGetImageBuffer(buffer) else { continue }
    var analysis = analyzer.analyze(pixelBuffer, timestamp: frameTimestamp(buffer), flipAveraged: false)
    if analysis.observation.rejection == nil, let embedding = analysis.observation.embedding,
      faceMatchScore(candidate: embedding, profile: profile).isBorderline(threshold: session.threshold)
    {
      analyzer.refineWithFlip(&analysis)
    }
    if let decision = session.ingest(analysis.observation) { return decision }
  }
  try Task.checkCancellation()
  return session.finish()
}

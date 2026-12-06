import CoreGraphics
import Foundation

/// One analyzed camera frame. The capture loop builds these; the sessions below decide, so every rule is testable without a camera.
struct FrameObservation {
  var timestamp: TimeInterval
  /// nil when the frame passes the dominant-face, quality, and pose gates and may count toward a match.
  var rejection: String?
  var faceBox: CGRect?
  var sample: FaceSample?
  var embedding: [Double]?
}

struct VerificationPolicy {
  static let standard = VerificationPolicy()

  var requiredFrames = 2
  var minConsistency = 0.80
  /// A face track breaks when consecutive embeddings, boxes, or timestamps disagree, so a live
  /// stranger cannot donate liveness evidence to a photo swapped in afterward.
  var trackContinuity = 0.60
  var minimumBoxOverlap = 0.30
  var maximumGap: TimeInterval = 0.5
  var trackLength = 90
  var passiveLivenessGrace: TimeInterval = 5
  var challengeLivenessGrace: TimeInterval = 8
}

func boxOverlap(_ a: CGRect, _ b: CGRect) -> Double {
  let intersection = a.intersection(b)
  guard !intersection.isNull, !intersection.isEmpty else { return 0 }
  let inter = Double(intersection.width * intersection.height)
  let union = Double(a.width * a.height + b.width * b.height) - inter
  return union > 0 ? inter / union : 0
}

private struct TrackedFrame {
  var timestamp: TimeInterval
  var box: CGRect
  var embedding: [Double]
  var sample: FaceSample
}

/// Continuous single-face track. Returns whether the new frame continued the existing track.
private func extend(_ track: inout [TrackedFrame], with frame: TrackedFrame, policy: VerificationPolicy) -> Bool {
  var continued = true
  if let last = track.last {
    let continuous = frame.timestamp - last.timestamp <= policy.maximumGap
      && boxOverlap(frame.box, last.box) >= policy.minimumBoxOverlap
      && dot(frame.embedding, last.embedding) >= policy.trackContinuity
    if !continuous {
      track.removeAll()
      continued = false
    }
  }
  track.append(frame)
  if track.count > policy.trackLength { track.removeFirst(track.count - policy.trackLength) }
  return continued
}

enum VerificationDecision: Equatable {
  case verified(confidence: Double)
  case rejected(reason: String, confidence: Double)
}

/// Sequential early exit: decide the moment two consecutive gated frames clear the strict dual gate
/// and the same continuous track carries liveness evidence, instead of waiting for a fixed frame count.
struct VerificationSession {
  let profile: OwnerFaceProfile
  let threshold: Double
  let challenge: IdentityChallenge
  var policy: VerificationPolicy
  var liveness: LivenessPolicy

  private var track: [TrackedFrame] = []
  private var strict: [MatchFrame] = []
  private var matchedAt: TimeInterval?
  private(set) var bestScore = 0.0
  private(set) var evaluatedFrames = 0
  private(set) var rejections: [String: Int] = [:]
  private(set) var lastAssessment: LivenessAssessment?

  init(
    profile: OwnerFaceProfile,
    baseThreshold: Double,
    challenge: IdentityChallenge,
    policy: VerificationPolicy = .standard,
    liveness: LivenessPolicy = .standard
  ) {
    self.profile = profile
    self.threshold = effectiveThreshold(base: baseThreshold, profile: profile)
    self.challenge = challenge
    self.policy = policy
    self.liveness = liveness
  }

  private var failureReason: String { challenge == .none ? "liveness_failed" : "challenge_failed" }

  private mutating func resetTrack() {
    track.removeAll()
    strict.removeAll()
    matchedAt = nil
  }

  mutating func ingest(_ frame: FrameObservation) -> VerificationDecision? {
    if let rejection = frame.rejection { rejections[rejection, default: 0] += 1 }
    if frame.rejection == "multiple_faces" {
      resetTrack()
      return nil
    }
    guard let sample = frame.sample, let embedding = frame.embedding, !embedding.isEmpty, let box = frame.faceBox else {
      if let last = track.last, frame.timestamp - last.timestamp > policy.maximumGap { resetTrack() }
      return nil
    }
    let normalized = l2Normalized(embedding)
    if !extend(&track, with: TrackedFrame(timestamp: frame.timestamp, box: box, embedding: normalized, sample: sample), policy: policy) {
      strict.removeAll()
      matchedAt = nil
    }
    let score = faceMatchScore(candidate: normalized, profile: profile)
    evaluatedFrames += 1
    bestScore = max(bestScore, score.combinedScore)

    let samples = track.map(\.sample)
    if presentationAttack(samples: samples, policy: liveness) != nil {
      return .rejected(reason: "replay_detected", confidence: bestScore)
    }
    if frame.rejection == nil {
      if score.passes(threshold: threshold) {
        strict.append(MatchFrame(embedding: normalized, score: score))
        if strict.count > policy.requiredFrames { strict.removeFirst(strict.count - policy.requiredFrames) }
      } else {
        strict.removeAll()
        matchedAt = nil
      }
    }
    guard let confidence = matchWindowConfidence(
      strict,
      threshold: threshold,
      required: policy.requiredFrames,
      minConsistency: policy.minConsistency
    ) else { return nil }

    let assessment = assessLiveness(samples: samples, challenge: challenge, policy: liveness)
    lastAssessment = assessment
    if assessment.passed { return .verified(confidence: confidence) }
    let since = matchedAt ?? frame.timestamp
    matchedAt = since
    let grace = challenge == .none ? policy.passiveLivenessGrace : policy.challengeLivenessGrace
    return frame.timestamp - since >= grace ? .rejected(reason: failureReason, confidence: confidence) : nil
  }

  func finish() -> VerificationDecision {
    let reason: String
    if matchedAt != nil {
      reason = failureReason
    } else if evaluatedFrames > 0 {
      reason = "mismatch"
    } else if rejections["multiple_faces", default: 0] > 0 {
      reason = "multiple_faces"
    } else if ["poor_quality", "face_too_small", "extreme_pose"].contains(where: { rejections[$0, default: 0] > 0 }) {
      reason = "poor_quality"
    } else {
      reason = "no_face"
    }
    return .rejected(reason: reason, confidence: bestScore)
  }
}

enum EnrollmentOutcome: Equatable {
  case enrolled(OwnerFaceProfile)
  case failed(String)
}

/// Collects quality-gated, flip-averaged samples from one continuous live track and builds the owner gallery.
struct EnrollmentSession {
  var policy: VerificationPolicy
  var liveness: LivenessPolicy
  var targetSamples = 12
  var minimumSamples = 5
  var sampleInterval: TimeInterval = 0.12
  /// Enrollment samples must agree with each other; a lower floor means the track mixed faces or lighting broke the model.
  var minimumGenuineFloor = 0.55

  private var track: [TrackedFrame] = []
  private var collected: [EnrollmentSample] = []
  private var lastCollectedAt = -Double.infinity
  private(set) var attack: String?
  private(set) var rejections: [String: Int] = [:]

  init(policy: VerificationPolicy = .standard, liveness: LivenessPolicy = .standard) {
    self.policy = policy
    self.liveness = liveness
  }

  var collectedCount: Int { collected.count }

  private var livenessPassed: Bool {
    assessLiveness(samples: track.map(\.sample), policy: liveness).passed
  }

  /// Returns true once enough samples and liveness evidence are in hand.
  mutating func ingest(_ frame: FrameObservation) -> Bool {
    if let rejection = frame.rejection { rejections[rejection, default: 0] += 1 }
    if frame.rejection == "multiple_faces" {
      track.removeAll()
      collected.removeAll()
      return false
    }
    guard let sample = frame.sample, let embedding = frame.embedding, !embedding.isEmpty, let box = frame.faceBox else {
      return false
    }
    let normalized = l2Normalized(embedding)
    if !extend(&track, with: TrackedFrame(timestamp: frame.timestamp, box: box, embedding: normalized, sample: sample), policy: policy) {
      collected.removeAll()
    }
    if let attack = presentationAttack(samples: track.map(\.sample), policy: liveness) {
      self.attack = attack
      return true
    }
    if frame.rejection == nil, frame.timestamp - lastCollectedAt >= sampleInterval {
      collected.append(EnrollmentSample(embedding: normalized, quality: sample.captureQuality ?? 0.5))
      lastCollectedAt = frame.timestamp
    }
    return collected.count >= targetSamples && livenessPassed
  }

  func finish() -> EnrollmentOutcome {
    if attack != nil { return .failed("replay_detected") }
    guard collected.count >= minimumSamples else {
      return .failed(track.isEmpty && rejections.isEmpty ? "no_face" : "poor_quality")
    }
    guard livenessPassed else { return .failed("liveness_failed") }
    guard let profile = buildOwnerFaceProfile(samples: collected) else { return .failed("no_face") }
    if let floor = profile.genuineFloor, floor < minimumGenuineFloor { return .failed("inconsistent_face") }
    return .enrolled(profile)
  }
}

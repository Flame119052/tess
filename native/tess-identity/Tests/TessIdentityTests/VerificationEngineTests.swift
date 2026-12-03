import CoreGraphics
import Foundation
import Testing
@testable import t3_identity

private let dimension = 16
private let owner = OwnerFaceProfile(
  centroid: unitVector(dimension, angle: 0),
  gallery: [unitVector(dimension, angle: 0.04), unitVector(dimension, angle: -0.04), unitVector(dimension, angle: 0.02, axis: 2)],
  genuineFloor: 0.8,
  genuineSpread: 0.02
)

private func ownerEmbedding(_ index: Int) -> [Double] { unitVector(dimension, angle: 0.01 * sin(Double(index)), axis: 3) }
private func strangerEmbedding(_ index: Int) -> [Double] { unitVector(dimension, angle: 1.2 + 0.01 * sin(Double(index)), axis: 4) }

private func frame(
  _ index: Int,
  embedding: [Double],
  eye: Double = 0.3,
  noseShift: Double = 0,
  rejection: String? = nil,
  hash: UInt64? = nil
) -> FrameObservation {
  FrameObservation(
    timestamp: Double(index) / 30,
    rejection: rejection,
    faceBox: CGRect(x: 0.35, y: 0.3, width: 0.3, height: 0.4),
    sample: faceSample(index, landmarks: frontalLandmarks(noseShift: Point2D(x: noseShift, y: 0)), eye: eye, hash: hash),
    embedding: embedding
  )
}

private func blinkEye(_ index: Int) -> Double { [3, 4].contains(index) ? 0.05 : 0.3 }

@Suite struct VerificationEngineTests {
  @Test func liveOwnerVerifiesTheMomentEvidenceAndConsensusMeet() {
    var session = VerificationSession(profile: owner, baseThreshold: 0.68, challenge: .none)
    var decisionIndex: Int?
    var decision: VerificationDecision?
    for index in 0..<30 {
      if let result = session.ingest(frame(index, embedding: ownerEmbedding(index), eye: blinkEye(index))) {
        decisionIndex = index
        decision = result
        break
      }
    }
    guard case .verified(let confidence) = decision else {
      Issue.record("expected verified, got \(String(describing: decision))")
      return
    }
    #expect(decisionIndex == 5)
    #expect(confidence > 0.9)
  }

  @Test func ownerPhotoMatchesButNeverVerifies() {
    var session = VerificationSession(profile: owner, baseThreshold: 0.68, challenge: .none)
    var decision: VerificationDecision?
    for index in 0..<200 {
      decision = session.ingest(frame(index, embedding: ownerEmbedding(index)))
      if decision != nil { break }
    }
    guard case .rejected(let reason, _) = decision else {
      Issue.record("expected a liveness rejection, got \(String(describing: decision))")
      return
    }
    #expect(reason == "liveness_failed")
  }

  @Test func liveStrangerIsAMismatch() {
    var session = VerificationSession(profile: owner, baseThreshold: 0.68, challenge: .none)
    for index in 0..<30 {
      #expect(session.ingest(frame(index, embedding: strangerEmbedding(index), eye: blinkEye(index))) == nil)
    }
    #expect(session.finish() == .rejected(reason: "mismatch", confidence: session.bestScore))
  }

  @Test func livenessCannotBeBorrowedFromALiveStrangerBeforeAPhotoSwap() {
    var session = VerificationSession(profile: owner, baseThreshold: 0.68, challenge: .none)
    for index in 0..<10 {
      #expect(session.ingest(frame(index, embedding: strangerEmbedding(index), eye: blinkEye(index), noseShift: Double(index) * 0.4)) == nil)
    }
    for index in 10..<60 {
      #expect(session.ingest(frame(index, embedding: ownerEmbedding(index), noseShift: 3.6)) == nil)
    }
  }

  @Test func flickeringReplayNeverReachesConsensus() {
    var session = VerificationSession(profile: owner, baseThreshold: 0.68, challenge: .none)
    for index in 0..<40 {
      let embedding = unitVector(dimension, angle: 0.55, axis: index.isMultiple(of: 2) ? 5 : 6)
      #expect(session.ingest(frame(index, embedding: embedding, eye: blinkEye(index % 8))) == nil)
    }
  }

  @Test func poorQualityFramesNeverCountAndMultipleFacesResetTheTrack() {
    var session = VerificationSession(profile: owner, baseThreshold: 0.68, challenge: .none)
    for index in 0..<20 {
      #expect(session.ingest(frame(index, embedding: ownerEmbedding(index), eye: blinkEye(index), rejection: "poor_quality")) == nil)
    }
    #expect(session.ingest(FrameObservation(timestamp: 21.0 / 30, rejection: "multiple_faces")) == nil)
    #expect(session.ingest(frame(22, embedding: ownerEmbedding(22))) == nil)
    #expect(session.ingest(frame(23, embedding: ownerEmbedding(23))) == nil)
    #expect(session.rejections["multiple_faces"] == 1)
  }

  @Test func frozenFramesAreAReplay() {
    var session = VerificationSession(profile: owner, baseThreshold: 0.68, challenge: .none)
    #expect(session.ingest(frame(0, embedding: ownerEmbedding(0), hash: 42)) == nil)
    guard case .rejected(let reason, _) = session.ingest(frame(1, embedding: ownerEmbedding(0), hash: 42)) else {
      Issue.record("frozen frames were not rejected")
      return
    }
    #expect(reason == "replay_detected")
  }

  @Test func activeChallengesGateVerification() {
    func run(_ challenge: IdentityChallenge, frames: Int = 400, turn: Bool) -> VerificationDecision? {
      var session = VerificationSession(profile: owner, baseThreshold: 0.68, challenge: challenge)
      for index in 0..<frames {
        let shift = turn ? min(3.5, Double(max(0, index - 3)) * 0.7) : 0
        if let decision = session.ingest(frame(index, embedding: ownerEmbedding(index), noseShift: shift)) { return decision }
      }
      return nil
    }
    guard case .verified = run(.turnHead, turn: true) else {
      Issue.record("a real head turn did not pass the turn challenge")
      return
    }
    guard case .rejected(let reason, _) = run(.blink, turn: true) else {
      Issue.record("blink challenge passed without a blink")
      return
    }
    #expect(reason == "challenge_failed")
    guard case .rejected(let stillReason, _) = run(.turnHead, turn: false) else {
      Issue.record("turn challenge passed without a turn")
      return
    }
    #expect(stillReason == "challenge_failed")
  }

  @Test func enrollmentBuildsADiverseProfileFromOneLiveTrack() throws {
    var session = EnrollmentSession()
    var completed = false
    for index in 0..<120 where !completed {
      let embedding = unitVector(dimension, angle: 0.05 * sin(Double(index) / 4), axis: 1 + index % 3)
      completed = session.ingest(frame(index, embedding: embedding, eye: blinkEye(index % 40)))
    }
    #expect(completed)
    guard case .enrolled(let profile) = session.finish() else {
      Issue.record("enrollment failed: \(session.finish())")
      return
    }
    #expect(profile.gallery.count <= 8 && profile.gallery.count >= 3)
    #expect(profile.sampleCount == 12)
    #expect(try #require(profile.genuineFloor) > 0.9)
  }

  @Test func enrollmentRejectsPhotosAndReplays() {
    var photo = EnrollmentSession()
    for index in 0..<120 { _ = photo.ingest(frame(index, embedding: ownerEmbedding(index))) }
    #expect(photo.finish() == .failed("liveness_failed"))

    var replay = EnrollmentSession()
    let first = replay.ingest(frame(0, embedding: ownerEmbedding(0), hash: 5))
    let second = replay.ingest(frame(1, embedding: ownerEmbedding(1), hash: 5))
    #expect(!first && second)
    #expect(replay.finish() == .failed("replay_detected"))

    #expect(EnrollmentSession().finish() == .failed("no_face"))
  }
}

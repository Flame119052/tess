import Foundation
import Testing
@testable import t3_identity

func gaussian(_ generator: inout SeededGenerator, sigma: Double) -> Double {
  let u1 = max(1e-12, Double.random(in: 0..<1, using: &generator))
  let u2 = Double.random(in: 0..<1, using: &generator)
  return sigma * (-2 * log(u1)).squareRoot() * cos(2 * .pi * u2)
}

func jittered(_ landmarks: FaceLandmarkPoints, sigma: Double, _ generator: inout SeededGenerator) -> FaceLandmarkPoints {
  func jitter(_ p: Point2D) -> Point2D { Point2D(x: p.x + gaussian(&generator, sigma: sigma), y: p.y + gaussian(&generator, sigma: sigma)) }
  return FaceLandmarkPoints(
    leftEye: jitter(landmarks.leftEye),
    rightEye: jitter(landmarks.rightEye),
    noseTip: jitter(landmarks.noseTip),
    leftMouth: jitter(landmarks.leftMouth),
    rightMouth: jitter(landmarks.rightMouth)
  )
}

func faceSample(
  _ index: Int,
  landmarks: FaceLandmarkPoints = frontalLandmarks(),
  eye: Double = 0.3,
  yaw: Double? = 0,
  hash: UInt64? = nil,
  glare: Bool = false,
  moire: Double = 0
) -> FaceSample {
  FaceSample(
    timestamp: Double(index) / 30,
    landmarks: landmarks,
    leftEyeOpenness: eye,
    rightEyeOpenness: eye,
    yaw: yaw,
    pitch: 0,
    roll: 0,
    captureQuality: 0.7,
    presentation: PresentationSignals(cropHash: hash ?? UInt64(index + 1), glare: glare, moireScore: moire, sharpness: 40)
  )
}

@Suite struct LivenessTests {
  @Test func blinkChallengeRequiresOpenClosedReopen() {
    var blink = BlinkChallenge()
    blink.ingest(0.30)
    #expect(blink.phase == .open(baseline: 0.30))
    blink.ingest(0.31)
    blink.ingest(0.08)
    guard case .closed = blink.phase else {
      Issue.record("expected closed, got \(blink.phase)")
      return
    }
    blink.ingest(0.05)
    #expect(!blink.completed)
    blink.ingest(0.29)
    #expect(blink.completed)

    var squint = BlinkChallenge()
    for value in [0.30, 0.26, 0.24, 0.30] { squint.ingest(value) }
    #expect(!squint.completed)

    var startsClosed = BlinkChallenge()
    for value in [0.04, 0.05, 0.04] { startsClosed.ingest(value) }
    #expect(startsClosed.phase == .waitingForOpenEyes)
  }

  @Test func turnHeadChallengeNeedsADeliberateHeldTurn() {
    var turn = TurnHeadChallenge()
    for value in [0.0, 0.002, -0.001] { turn.ingest(value) }
    guard case .awaitingTurn = turn.phase else {
      Issue.record("expected awaitingTurn, got \(turn.phase)")
      return
    }
    for value in [0.02, 0.05, 0.08, 0.10, 0.10, 0.10] { turn.ingest(value) }
    #expect(turn.completed)

    var spike = TurnHeadChallenge()
    for value in [0.0, 0.0, 0.0, 0.12, 0.0, 0.0, 0.0] { spike.ingest(value) }
    #expect(!spike.completed)

    var generator = SeededGenerator(state: 7)
    var jitter = TurnHeadChallenge()
    for _ in 0..<60 { jitter.ingest(gaussian(&generator, sigma: 0.008)) }
    #expect(!jitter.completed)
  }

  /// A flat photo or phone moved, rotated, scaled and tilted in front of the camera: only affine motion.
  @Test func handheldPhotoOrPhoneNeverEarnsLiveness() {
    var generator = SeededGenerator(state: 99)
    let samples = (0..<45).map { index -> FaceSample in
      let t = Double(index) / 44
      let roll = 0.25 * sin(t * 6)
      let tilt = 1 - 0.25 * t
      let moved = affine(
        frontalLandmarks(),
        a: tilt * cos(roll),
        b: -sin(roll),
        c: tilt * sin(roll),
        d: cos(roll),
        tx: 60 * sin(t * 9),
        ty: 40 * cos(t * 7)
      )
      return faceSample(index, landmarks: jittered(moved, sigma: 0.5, &generator), yaw: 0.1 * sin(t * 5))
    }
    for challenge in [IdentityChallenge.none, .turnHead, .blink] {
      #expect(!assessLiveness(samples: samples, challenge: challenge).passed, "\(challenge) passed for a flat photo")
    }
  }

  @Test func stillPhotoLandmarkNoiseStaysBelowTheAdaptiveFloor() {
    var generator = SeededGenerator(state: 3)
    let samples = (0..<60).map { faceSample($0, landmarks: jittered(frontalLandmarks(), sigma: 0.7, &generator)) }
    let assessment = assessLiveness(samples: samples)
    #expect(!assessment.passed)
    #expect(assessment.rejection == "no_liveness_evidence")
  }

  @Test func genuineHeadMotionOrBlinkPassesPassiveLiveness() {
    var generator = SeededGenerator(state: 11)
    let moving = (0..<12).map { index in
      faceSample(index, landmarks: jittered(frontalLandmarks(noseShift: Point2D(x: Double(index) * 0.25, y: 0)), sigma: 0.3, &generator))
    }
    #expect(assessLiveness(samples: moving).passed)
    #expect(assessLiveness(samples: moving).motion3DObserved)

    let blinking = [0.31, 0.30, 0.07, 0.05, 0.30].enumerated().map { faceSample($0.offset, eye: $0.element) }
    #expect(assessLiveness(samples: blinking).passed)
    #expect(assessLiveness(samples: blinking, challenge: .blink).passed)
    #expect(!assessLiveness(samples: blinking, challenge: .turnHead).passed)
  }

  @Test func turnHeadChallengePassesOnlyForA3DTurn() {
    let turn = (0..<14).map { index in
      faceSample(index, landmarks: frontalLandmarks(noseShift: Point2D(x: min(3.5, Double(max(0, index - 3)) * 0.7), y: 0)))
    }
    #expect(assessLiveness(samples: turn, challenge: .turnHead).passed)
    #expect(!assessLiveness(samples: turn, challenge: .blink).passed)
  }

  @Test func presentationAttacksEndTheAttempt() {
    let frozen = (0..<4).map { faceSample($0, hash: 99) }
    let frozenAssessment = assessLiveness(samples: frozen)
    #expect(frozenAssessment.attack && frozenAssessment.rejection == "frozen_frame")

    let glare = (0..<6).map { faceSample($0, glare: $0 % 2 == 0) }
    #expect(presentationAttack(samples: glare) == "screen_glare")

    let moire = (0..<6).map { faceSample($0, moire: $0 < 4 ? 120 : 5) }
    #expect(presentationAttack(samples: moire) == "screen_moire")

    let tilted = (0..<10).map { index -> FaceSample in
      let yaw = Double(index) * 0.035
      return faceSample(index, landmarks: affine(frontalLandmarks(), a: cos(yaw), b: 0, c: 0, d: 1, tx: 0, ty: 0), yaw: yaw)
    }
    #expect(presentationAttack(samples: tilted) == "planar_motion")
    #expect(presentationAttack(samples: (0..<10).map { faceSample($0) }) == nil)
  }

  @Test func moireScoreSeparatesScreenGridsFromSkin() {
    var generator = SeededGenerator(state: 5)
    let smooth = (0..<(64 * 64)).map { index -> Float in
      let x = Double(index % 64) / 64
      let y = Double(index / 64) / 64
      let shading = 128 + 35 * sin(2 * .pi * 1.3 * x) * cos(2 * .pi * 0.8 * y) + 12 * exp(-((x - 0.5) * (x - 0.5) + (y - 0.4) * (y - 0.4)) * 30)
      return Float(shading + gaussian(&generator, sigma: 2))
    }
    let skin = moireScore(gray: smooth)
    let screen = moireScore(gray: (0..<(64 * 64)).map { index in
      let x = Double(index % 64)
      let y = Double(index / 64)
      return smooth[index] + Float(18 * sin(2 * .pi * (17 * x + 11 * y) / 64))
    })
    #expect(skin < LivenessPolicy.standard.moireThreshold, "skin scored \(skin)")
    #expect(screen > LivenessPolicy.standard.moireThreshold * 4, "screen scored \(screen)")
  }

  @Test func presentationMeasurementHashesCropsAndFlagsGlare() {
    func measure(_ fill: (Int, Int) -> (UInt8, UInt8, UInt8)) -> PresentationSignals {
      var bytes = [UInt8](repeating: 255, count: 112 * 112 * 4)
      for y in 0..<112 {
        for x in 0..<112 {
          let (r, g, b) = fill(x, y)
          bytes[(y * 112 + x) * 4 + 2] = r
          bytes[(y * 112 + x) * 4 + 1] = g
          bytes[(y * 112 + x) * 4 + 0] = b
        }
      }
      return bytes.withUnsafeBytes {
        measurePresentation(bytes: $0, width: 112, height: 112, bytesPerRow: 448, redOffset: 2, greenOffset: 1, blueOffset: 0)
      }
    }
    let skin = measure { x, y in (UInt8(170 + (x * y) % 20), UInt8(120 + x % 15), UInt8(95 + y % 10)) }
    let skinAgain = measure { x, y in (UInt8(170 + (x * y) % 20), UInt8(120 + x % 15), UInt8(95 + y % 10)) }
    let changed = measure { x, y in x == 50 && y == 50 ? (0, 0, 0) : (UInt8(170 + (x * y) % 20), UInt8(120 + x % 15), UInt8(95 + y % 10)) }
    let glare = measure { x, y in (20..<90).contains(x) && (30..<100).contains(y) ? (250, 250, 248) : (180, 130, 100) }
    #expect(!skin.glare)
    #expect(skin.cropHash == skinAgain.cropHash)
    #expect(skin.cropHash != changed.cropHash)
    #expect(skin.sharpness > 0)
    #expect(glare.glare)
  }
}

import Accelerate
import Foundation

enum IdentityChallenge: String, Codable {
  case none
  case blink
  case turnHead = "turn_head"
}

/// Presentation-attack measurements taken on the aligned 112×112 face crop.
struct PresentationSignals: Equatable {
  var cropHash: UInt64?
  var glare = false
  var moireScore = 0.0
  var sharpness = 0.0
}

struct FaceSample: Equatable {
  var timestamp: TimeInterval
  var landmarks: FaceLandmarkPoints?
  var leftEyeOpenness: Double?
  var rightEyeOpenness: Double?
  var yaw: Double?
  var pitch: Double?
  var roll: Double?
  var captureQuality: Double?
  var presentation = PresentationSignals()

  var eyeOpenness: Double? {
    switch (leftEyeOpenness, rightEyeOpenness) {
    case let (left?, right?): return (left + right) / 2
    case let (left?, nil): return left
    case let (nil, right?): return right
    default: return nil
    }
  }

  var noseCoordinates: Point2D? { landmarks?.noseFaceCoordinates }
}

struct LivenessPolicy {
  static let standard = LivenessPolicy()

  var minimumOpenEye = 0.10
  var blinkClosedRatio = 0.65
  var blinkReopenRatio = 0.85
  /// Minimum smoothed swing of the affine-invariant nose coordinates, in face-frame units.
  var parallaxFloor = 0.035
  var parallaxNoiseMultiple = 6.0
  var turnFloor = 0.07
  var turnNoiseMultiple = 8.0
  var turnHoldFrames = 2
  /// Vision reports this much yaw/pitch change while the nose stays locked to the face plane: a flat picture being tilted.
  var planarTiltAngle = 0.25
  var planarTiltMaxParallax = 0.015
  var planarTiltMinimumFrames = 6
  var moireThreshold = 45.0
  var glareFrameFraction = 1.0 / 3.0
  var moireFrameFraction = 0.5
  var minimumAttackFrames = 4
}

func median(_ values: [Double]) -> Double {
  guard !values.isEmpty else { return 0 }
  let sorted = values.sorted()
  let middle = sorted.count / 2
  return sorted.count.isMultiple(of: 2) ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
}

func medianFiltered(_ values: [Double], radius: Int) -> [Double] {
  guard radius > 0, values.count > 2 else { return values }
  return values.indices.map { index in
    median(Array(values[max(0, index - radius)...min(values.count - 1, index + radius)]))
  }
}

/// Robust per-frame noise σ from second differences (MAD). A steady genuine movement has zero second difference,
/// so it never inflates the noise floor it has to clear; landmark jitter does.
func differenceNoise(_ values: [Double]) -> Double {
  guard values.count >= 4 else { return 0 }
  let curvature = (1..<(values.count - 1)).map { abs(values[$0 + 1] - 2 * values[$0] + values[$0 - 1]) }
  return 1.4826 * median(curvature) / 6.0.squareRoot()
}

private func range(_ values: [Double]) -> Double {
  guard let minimum = values.min(), let maximum = values.max() else { return 0 }
  return maximum - minimum
}

/// open → closed (relative drop) → reopened. A printed photo or a still screen can never complete it.
struct BlinkChallenge {
  enum Phase: Equatable {
    case waitingForOpenEyes
    case open(baseline: Double)
    case closed(baseline: Double)
    case completed
  }

  var policy = LivenessPolicy.standard
  private(set) var phase = Phase.waitingForOpenEyes

  var completed: Bool { phase == .completed }

  mutating func ingest(_ openness: Double?) {
    guard let value = openness, value.isFinite else { return }
    switch phase {
    case .waitingForOpenEyes:
      if value >= policy.minimumOpenEye { phase = .open(baseline: value) }
    case .open(let baseline):
      if value <= baseline * policy.blinkClosedRatio {
        phase = .closed(baseline: baseline)
      } else {
        phase = .open(baseline: value > baseline ? 0.5 * (baseline + value) : 0.9 * baseline + 0.1 * value)
      }
    case .closed(let baseline):
      if value >= baseline * policy.blinkReopenRatio { phase = .completed }
    case .completed:
      break
    }
  }
}

/// baseline → deliberate turn past a noise-scaled delta → held for consecutive frames.
/// It tracks the affine-invariant nose offset, so tilting or rotating a flat photo or phone never advances it.
struct TurnHeadChallenge {
  enum Phase: Equatable {
    case calibrating
    case awaitingTurn(baseline: Double)
    case holding(baseline: Double, direction: Double, frames: Int)
    case completed
  }

  var policy = LivenessPolicy.standard
  private(set) var phase = Phase.calibrating
  private var raw: [Double] = []

  var completed: Bool { phase == .completed }

  mutating func ingest(_ offset: Double?) {
    guard let offset, offset.isFinite, phase != .completed else { return }
    raw.append(offset)
    let smoothed = median(Array(raw.suffix(3)))
    let needed = max(policy.turnFloor, policy.turnNoiseMultiple * differenceNoise(raw))
    switch phase {
    case .calibrating:
      if raw.count >= 3 { phase = .awaitingTurn(baseline: median(Array(raw.prefix(3)))) }
    case .awaitingTurn(let baseline):
      let delta = smoothed - baseline
      if abs(delta) >= needed { phase = .holding(baseline: baseline, direction: delta > 0 ? 1 : -1, frames: 1) }
    case .holding(let baseline, let direction, let frames):
      let delta = (smoothed - baseline) * direction
      if delta >= needed * 0.8 {
        phase = frames + 1 >= policy.turnHoldFrames ? .completed : .holding(baseline: baseline, direction: direction, frames: frames + 1)
      } else {
        phase = .awaitingTurn(baseline: baseline)
      }
    case .completed:
      break
    }
  }
}

func observedBlink(samples: [FaceSample], policy: LivenessPolicy = .standard) -> Bool {
  var challenge = BlinkChallenge(policy: policy)
  for sample in samples { challenge.ingest(sample.eyeOpenness) }
  return challenge.completed
}

func observedHeadTurn(samples: [FaceSample], policy: LivenessPolicy = .standard) -> Bool {
  var challenge = TurnHeadChallenge(policy: policy)
  for sample in samples { challenge.ingest(sample.noseCoordinates?.x) }
  return challenge.completed
}

/// Smoothed swing of the nose in the face's own frame against the frame-to-frame noise floor.
func noseParallax(samples: [FaceSample]) -> (swing: Double, noise: Double) {
  let coordinates = samples.compactMap(\.noseCoordinates)
  guard coordinates.count >= 3 else { return (0, 0) }
  let axes = [coordinates.map(\.x), coordinates.map(\.y)]
  let swing = axes.map { range(medianFiltered($0, radius: 2)) }.max() ?? 0
  let noise = axes.map(differenceNoise).max() ?? 0
  return (swing, noise)
}

func observed3DMotion(samples: [FaceSample], policy: LivenessPolicy = .standard) -> Bool {
  guard samples.compactMap(\.noseCoordinates).count >= 5 else { return false }
  let parallax = noseParallax(samples: samples)
  return parallax.swing >= max(policy.parallaxFloor, policy.parallaxNoiseMultiple * parallax.noise)
}

func planarTiltDetected(samples: [FaceSample], policy: LivenessPolicy = .standard) -> Bool {
  guard samples.compactMap(\.noseCoordinates).count >= policy.planarTiltMinimumFrames else { return false }
  let angleSwing = max(range(samples.compactMap(\.yaw)), range(samples.compactMap(\.pitch)))
  return angleSwing >= policy.planarTiltAngle && noseParallax(samples: samples).swing < policy.planarTiltMaxParallax
}

/// Evidence that the face is a flat or replayed presentation. Each check is cheap and conservative; any hit ends the attempt.
func presentationAttack(samples: [FaceSample], policy: LivenessPolicy = .standard) -> String? {
  for (previous, current) in zip(samples, samples.dropFirst()) {
    if let hash = current.presentation.cropHash, hash == previous.presentation.cropHash { return "frozen_frame" }
  }
  if samples.count >= policy.minimumAttackFrames {
    let count = Double(samples.count)
    if Double(samples.filter(\.presentation.glare).count) / count > policy.glareFrameFraction { return "screen_glare" }
    let moire = samples.filter { $0.presentation.moireScore >= policy.moireThreshold }.count
    if Double(moire) / count >= policy.moireFrameFraction { return "screen_moire" }
  }
  return planarTiltDetected(samples: samples, policy: policy) ? "planar_motion" : nil
}

struct LivenessAssessment: Equatable {
  var passed: Bool
  /// An attack name when `attack` is true, otherwise why the evidence is still missing.
  var rejection: String?
  var attack: Bool
  var blinkObserved: Bool
  var turnObserved: Bool
  var motion3DObserved: Bool
}

/// Whole-frame translation is never evidence: anyone can slide a photo. Only a blink or a 3D nose
/// displacement that survives an affine-invariant test counts, and every presentation-attack hit fails.
func assessLiveness(
  samples: [FaceSample],
  challenge: IdentityChallenge = .none,
  policy: LivenessPolicy = .standard
) -> LivenessAssessment {
  let blink = observedBlink(samples: samples, policy: policy)
  let turn = observedHeadTurn(samples: samples, policy: policy)
  let motion = observed3DMotion(samples: samples, policy: policy)
  func result(_ passed: Bool, _ rejection: String?, attack: Bool = false) -> LivenessAssessment {
    LivenessAssessment(
      passed: passed,
      rejection: rejection,
      attack: attack,
      blinkObserved: blink,
      turnObserved: turn,
      motion3DObserved: motion
    )
  }
  if let attack = presentationAttack(samples: samples, policy: policy) { return result(false, attack, attack: true) }
  guard samples.count >= 2 else { return result(false, "insufficient_samples") }
  switch challenge {
  case .none: return blink || motion ? result(true, nil) : result(false, "no_liveness_evidence")
  case .blink: return blink ? result(true, nil) : result(false, "challenge_pending")
  case .turnHead: return turn ? result(true, nil) : result(false, "challenge_pending")
  }
}

struct FrameStatistics: Equatable {
  var sampleCount = 0
  var meanLuminance = 0.0
  var luminanceStdDev = 0.0
  var meanSaturation = 0.0
  var specularRatio = 0.0
  var largestSpecularComponentRatio = 0.0
}

/// Large, connected, colorless clipped highlights over the face: the reflection of a glossy phone or monitor.
func indicatesSpecularScreenGlare(_ statistics: FrameStatistics) -> Bool {
  statistics.sampleCount >= 256
    && statistics.specularRatio > 0.08
    && statistics.largestSpecularComponentRatio > 0.025
    && statistics.meanSaturation < 0.18
    && statistics.luminanceStdDev < 48
}

private let moireFFTSetup = vDSP_create_fftsetup(6, FFTRadix(kFFTRadix2))

/// Isolated high-frequency spectral peaks on a 64×64 face patch. Skin falls off smoothly; a recaptured
/// screen or halftone print leaves a periodic grid that shows up as a lone peak far above the annulus median.
func moireScore(gray: [Float], side: Int = 64) -> Double {
  guard side == 64, gray.count == side * side, let setup = moireFFTSetup else { return 0 }
  let mean = gray.reduce(0, +) / Float(gray.count)
  var real = [Float](repeating: 0, count: gray.count)
  var imaginary = [Float](repeating: 0, count: gray.count)
  for y in 0..<side {
    let wy = 0.5 - 0.5 * cos(2 * Float.pi * Float(y) / Float(side - 1))
    for x in 0..<side {
      let wx = 0.5 - 0.5 * cos(2 * Float.pi * Float(x) / Float(side - 1))
      real[y * side + x] = (gray[y * side + x] - mean) * wx * wy
    }
  }
  real.withUnsafeMutableBufferPointer { realPointer in
    imaginary.withUnsafeMutableBufferPointer { imaginaryPointer in
      var split = DSPSplitComplex(realp: realPointer.baseAddress!, imagp: imaginaryPointer.baseAddress!)
      vDSP_fft2d_zip(setup, &split, 1, 0, 6, 6, FFTDirection(kFFTDirection_Forward))
    }
  }
  let power = (0..<gray.count).map { Double(real[$0] * real[$0] + imaginary[$0] * imaginary[$0]) }
  func frequency(_ index: Int) -> Int { index < side / 2 ? index : index - side }
  var annulus: [(index: Int, value: Double)] = []
  for ky in 0..<side {
    for kx in 0..<side {
      let fx = frequency(kx)
      let fy = frequency(ky)
      let radius = Double(fx * fx + fy * fy).squareRoot()
      guard radius >= 10, radius <= 30, abs(fx) > 1, abs(fy) > 1 else { continue }
      annulus.append((ky * side + kx, power[ky * side + kx]))
    }
  }
  let floor = median(annulus.map(\.value))
  guard floor > 0 else { return 0 }
  var best = 0.0
  for (index, value) in annulus {
    let x = index % side
    let y = index / side
    var neighbors = 0.0
    for dy in -1...1 {
      for dx in -1...1 where dx != 0 || dy != 0 {
        neighbors += power[((y + dy + side) % side) * side + (x + dx + side) % side]
      }
    }
    if value >= 3 * (neighbors / 8) { best = max(best, value / floor) }
  }
  return best
}

/// Hash, glare, sharpness and moiré for one aligned crop. Channel offsets let it read BGRA or ARGB buffers.
func measurePresentation(
  bytes: UnsafeRawBufferPointer,
  width: Int,
  height: Int,
  bytesPerRow: Int,
  redOffset: Int,
  greenOffset: Int,
  blueOffset: Int
) -> PresentationSignals {
  guard width == arcFaceInputSize, height == arcFaceInputSize, bytes.count >= bytesPerRow * height else {
    return PresentationSignals()
  }
  var hash: UInt64 = 0xcbf2_9ce4_8422_2325
  var gray = [Float](repeating: 0, count: width * height)
  for y in 0..<height {
    for x in 0..<width {
      let offset = y * bytesPerRow + x * 4
      let r = bytes[offset + redOffset]
      let g = bytes[offset + greenOffset]
      let b = bytes[offset + blueOffset]
      hash = (hash ^ UInt64(r)) &* 0x0000_0100_0000_01b3
      hash = (hash ^ UInt64(g)) &* 0x0000_0100_0000_01b3
      hash = (hash ^ UInt64(b)) &* 0x0000_0100_0000_01b3
      gray[y * width + x] = 0.2126 * Float(r) + 0.7152 * Float(g) + 0.0722 * Float(b)
    }
  }

  let regionX = 16..<96
  let regionY = 24..<104
  let grid = 40
  var specular = [Bool](repeating: false, count: grid * grid)
  var luminance: [Double] = []
  var saturation = 0.0
  for gy in 0..<grid {
    for gx in 0..<grid {
      let x = regionX.lowerBound + gx * 2
      let y = regionY.lowerBound + gy * 2
      let offset = y * bytesPerRow + x * 4
      let r = Double(bytes[offset + redOffset])
      let g = Double(bytes[offset + greenOffset])
      let b = Double(bytes[offset + blueOffset])
      let maximum = max(r, g, b)
      let minimum = min(r, g, b)
      luminance.append(0.2126 * r + 0.7152 * g + 0.0722 * b)
      saturation += maximum == 0 ? 0 : (maximum - minimum) / maximum
      specular[gy * grid + gx] = maximum > 235 && maximum - minimum < 30
    }
  }
  var visited = [Bool](repeating: false, count: specular.count)
  var largestComponent = 0
  for start in specular.indices where specular[start] && !visited[start] {
    var stack = [start]
    visited[start] = true
    var size = 0
    while let cell = stack.popLast() {
      size += 1
      let cx = cell % grid
      let cy = cell / grid
      for (nx, ny) in [(cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)]
      where nx >= 0 && nx < grid && ny >= 0 && ny < grid {
        let neighbor = ny * grid + nx
        if specular[neighbor], !visited[neighbor] {
          visited[neighbor] = true
          stack.append(neighbor)
        }
      }
    }
    largestComponent = max(largestComponent, size)
  }
  let count = Double(luminance.count)
  let meanLuminance = luminance.reduce(0, +) / count
  let variance = luminance.reduce(0) { $0 + ($1 - meanLuminance) * ($1 - meanLuminance) } / count
  let statistics = FrameStatistics(
    sampleCount: luminance.count,
    meanLuminance: meanLuminance,
    luminanceStdDev: variance.squareRoot(),
    meanSaturation: saturation / count,
    specularRatio: Double(specular.filter { $0 }.count) / count,
    largestSpecularComponentRatio: Double(largestComponent) / count
  )

  var laplacianSum = 0.0
  var laplacianSquares = 0.0
  var laplacianCount = 0.0
  for y in regionY {
    for x in regionX {
      let center = gray[y * width + x]
      let value = Double(gray[(y - 1) * width + x] + gray[(y + 1) * width + x] + gray[y * width + x - 1] + gray[y * width + x + 1] - 4 * center)
      laplacianSum += value
      laplacianSquares += value * value
      laplacianCount += 1
    }
  }
  let laplacianMean = laplacianSum / laplacianCount

  var patch = [Float](repeating: 0, count: 64 * 64)
  for y in 0..<64 {
    for x in 0..<64 { patch[y * 64 + x] = gray[(30 + y) * width + 24 + x] }
  }

  return PresentationSignals(
    cropHash: hash,
    glare: indicatesSpecularScreenGlare(statistics),
    moireScore: moireScore(gray: patch),
    sharpness: laplacianSquares / laplacianCount - laplacianMean * laplacianMean
  )
}

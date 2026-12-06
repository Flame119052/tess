import CoreGraphics
import Foundation

struct Point2D: Codable, Equatable {
  var x: Double
  var y: Double

  func distance(to other: Point2D) -> Double {
    ((x - other.x) * (x - other.x) + (y - other.y) * (y - other.y)).squareRoot()
  }

  static func + (lhs: Point2D, rhs: Point2D) -> Point2D { Point2D(x: lhs.x + rhs.x, y: lhs.y + rhs.y) }
  static func - (lhs: Point2D, rhs: Point2D) -> Point2D { Point2D(x: lhs.x - rhs.x, y: lhs.y - rhs.y) }
  static func * (lhs: Point2D, scale: Double) -> Point2D { Point2D(x: lhs.x * scale, y: lhs.y * scale) }
}

func meanPoint(_ points: [Point2D]) -> Point2D? {
  guard !points.isEmpty else { return nil }
  let sum = points.reduce(Point2D(x: 0, y: 0), +)
  return sum * (1 / Double(points.count))
}

/// Five ArcFace landmarks in one pixel space. `leftEye` is the eye with the smaller image x.
struct FaceLandmarkPoints: Equatable {
  var leftEye: Point2D
  var rightEye: Point2D
  var noseTip: Point2D
  var leftMouth: Point2D
  var rightMouth: Point2D

  var ordered: [Point2D] { [leftEye, rightEye, noseTip, leftMouth, rightMouth] }
  var interOcularDistance: Double { leftEye.distance(to: rightEye) }

  /// Nose position in the face's own eye/mouth frame: `nose = eyeMid + u * (rightEye - leftEye) + v * (mouthMid - eyeMid)`.
  /// Any affine motion of a flat picture (shift, scale, roll, tilt, shear) leaves (u, v) unchanged; only a real 3D nose moves them.
  var noseFaceCoordinates: Point2D? {
    let eyeMid = (leftEye + rightEye) * 0.5
    let mouthMid = (leftMouth + rightMouth) * 0.5
    let e = rightEye - leftEye
    let m = mouthMid - eyeMid
    let n = noseTip - eyeMid
    let determinant = e.x * m.y - e.y * m.x
    guard abs(determinant) > 1e-9 else { return nil }
    return Point2D(x: (n.x * m.y - n.y * m.x) / determinant, y: (e.x * n.y - e.y * n.x) / determinant)
  }
}

let arcFaceInputSize = 112

/// InsightFace's canonical 112×112 five-point template, top-left origin.
let arcFaceTemplate: [Point2D] = [
  Point2D(x: 38.2946, y: 51.6963),
  Point2D(x: 73.5318, y: 51.5014),
  Point2D(x: 56.0252, y: 71.7366),
  Point2D(x: 41.5493, y: 92.3655),
  Point2D(x: 70.7299, y: 92.2041),
]

/// The template in Core Image / Vision space, where y grows upward from the bottom edge.
let arcFaceTemplateBottomLeft = arcFaceTemplate.map { Point2D(x: $0.x, y: Double(arcFaceInputSize) - $0.y) }

/// Vision landmark points are normalized to the face box, and the face box is normalized to the image; both use a bottom-left origin.
func visionLandmarkToPixel(_ point: CGPoint, faceBox: CGRect, imageWidth: Int, imageHeight: Int) -> Point2D {
  Point2D(
    x: (Double(faceBox.minX) + Double(point.x) * Double(faceBox.width)) * Double(imageWidth),
    y: (Double(faceBox.minY) + Double(point.y) * Double(faceBox.height)) * Double(imageHeight)
  )
}

/// Rotation + uniform scale + translation: x' = a·x − b·y + tx, y' = b·x + a·y + ty.
struct SimilarityTransform: Equatable {
  var a: Double
  var b: Double
  var tx: Double
  var ty: Double

  var scale: Double { (a * a + b * b).squareRoot() }
  var rotation: Double { atan2(b, a) }

  func apply(_ point: Point2D) -> Point2D {
    Point2D(x: a * point.x - b * point.y + tx, y: b * point.x + a * point.y + ty)
  }

  var cgAffineTransform: CGAffineTransform {
    CGAffineTransform(a: a, b: b, c: -b, d: a, tx: tx, ty: ty)
  }
}

/// Closed-form least-squares similarity (Umeyama 1991 restricted to proper rotations, so it never reflects or shears).
func umeyamaSimilarity(source: [Point2D], target: [Point2D]) -> SimilarityTransform? {
  guard source.count == target.count, source.count >= 2,
    let meanSource = meanPoint(source), let meanTarget = meanPoint(target)
  else { return nil }
  var variance = 0.0
  var numeratorA = 0.0
  var numeratorB = 0.0
  for (sourcePoint, targetPoint) in zip(source, target) {
    let s = sourcePoint - meanSource
    let t = targetPoint - meanTarget
    variance += s.x * s.x + s.y * s.y
    numeratorA += t.x * s.x + t.y * s.y
    numeratorB += t.y * s.x - t.x * s.y
  }
  guard variance > 1e-9 else { return nil }
  let a = numeratorA / variance
  let b = numeratorB / variance
  return SimilarityTransform(
    a: a,
    b: b,
    tx: meanTarget.x - a * meanSource.x + b * meanSource.y,
    ty: meanTarget.y - b * meanSource.x - a * meanSource.y
  )
}

/// Maps image landmarks (bottom-left pixel space) onto the ArcFace template (bottom-left 112×112 space).
func arcFaceAlignment(_ landmarks: FaceLandmarkPoints) -> SimilarityTransform? {
  guard let transform = umeyamaSimilarity(source: landmarks.ordered, target: arcFaceTemplateBottomLeft),
    transform.scale.isFinite, transform.scale > 0.02, transform.scale < 20
  else { return nil }
  return transform
}

func l2Normalized(_ values: [Double]) -> [Double] {
  let norm = values.reduce(0) { $0 + $1 * $1 }.squareRoot()
  guard norm > 0, norm.isFinite else { return values }
  return values.map { $0 / norm }
}

func dot(_ lhs: [Double], _ rhs: [Double]) -> Double {
  var sum = 0.0
  for index in 0..<min(lhs.count, rhs.count) { sum += lhs[index] * rhs[index] }
  return sum
}

func cosineSimilarity(_ lhs: [Double], _ rhs: [Double]) -> Double {
  guard lhs.count == rhs.count, !lhs.isEmpty else { return 0 }
  return max(-1, min(1, dot(l2Normalized(lhs), l2Normalized(rhs))))
}

func weightedAverageEmbeddings(_ embeddings: [[Double]], weights: [Double]? = nil) -> [Double]? {
  guard let first = embeddings.first, !first.isEmpty,
    embeddings.allSatisfy({ $0.count == first.count }),
    weights == nil || weights?.count == embeddings.count
  else { return nil }
  var sum = Array(repeating: 0.0, count: first.count)
  for (index, embedding) in embeddings.enumerated() {
    let weight = weights?[index] ?? 1
    let normalized = l2Normalized(embedding)
    for dimension in 0..<sum.count { sum[dimension] += weight * normalized[dimension] }
  }
  return l2Normalized(sum)
}

func averageEmbeddings(_ embeddings: [[Double]]) -> [Double]? {
  weightedAverageEmbeddings(embeddings)
}

struct EnrollmentSample {
  var embedding: [Double]
  var quality: Double
}

/// Owner profile kept in the Keychain. Embeddings are packed as little-endian Float32 so a 512-d gallery stays a few KB.
struct OwnerFaceProfile: Equatable {
  static let currentVersion = 2

  var version: Int
  var centroid: [Double]
  var gallery: [[Double]]
  /// Lowest leave-one-out similarity between an enrollment sample and the rest of the enrollment.
  var genuineFloor: Double?
  var genuineSpread: Double?
  var sampleCount: Int

  init(
    centroid: [Double],
    gallery: [[Double]],
    genuineFloor: Double? = nil,
    genuineSpread: Double? = nil,
    sampleCount: Int? = nil,
    version: Int = OwnerFaceProfile.currentVersion
  ) {
    self.version = version
    self.centroid = l2Normalized(centroid)
    self.gallery = gallery.map(l2Normalized)
    self.genuineFloor = genuineFloor
    self.genuineSpread = genuineSpread
    self.sampleCount = sampleCount ?? max(1, gallery.count)
  }
}

func packFloat32(_ values: [Double]) -> String {
  let bits = values.map { Float32($0).bitPattern.littleEndian }
  return bits.withUnsafeBytes { Data($0) }.base64EncodedString()
}

func unpackFloat32(_ encoded: String) -> [Double]? {
  guard let data = Data(base64Encoded: encoded), !data.isEmpty, data.count % 4 == 0 else { return nil }
  return data.withUnsafeBytes { raw in
    (0..<data.count / 4).map { index in
      Double(Float32(bitPattern: UInt32(littleEndian: raw.loadUnaligned(fromByteOffset: index * 4, as: UInt32.self))))
    }
  }
}

extension OwnerFaceProfile: Codable {
  private enum CodingKeys: String, CodingKey {
    case version, centroid, gallery, genuineFloor, genuineSpread, sampleCount
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let version = try container.decodeIfPresent(Int.self, forKey: .version) ?? 1
    let centroid: [Double]
    let gallery: [[Double]]
    if version >= 2 {
      guard let decoded = unpackFloat32(try container.decode(String.self, forKey: .centroid)) else {
        throw DecodingError.dataCorruptedError(forKey: .centroid, in: container, debugDescription: "invalid embedding")
      }
      centroid = decoded
      gallery = try container.decode([String].self, forKey: .gallery).compactMap(unpackFloat32)
    } else {
      centroid = try container.decode([Double].self, forKey: .centroid)
      gallery = try container.decodeIfPresent([[Double]].self, forKey: .gallery) ?? [centroid]
    }
    guard !centroid.isEmpty, gallery.allSatisfy({ $0.count == centroid.count }) else {
      throw DecodingError.dataCorruptedError(forKey: .gallery, in: container, debugDescription: "dimension mismatch")
    }
    self.init(
      centroid: centroid,
      gallery: gallery.isEmpty ? [centroid] : gallery,
      genuineFloor: try container.decodeIfPresent(Double.self, forKey: .genuineFloor),
      genuineSpread: try container.decodeIfPresent(Double.self, forKey: .genuineSpread),
      sampleCount: try container.decodeIfPresent(Int.self, forKey: .sampleCount),
      version: version
    )
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(OwnerFaceProfile.currentVersion, forKey: .version)
    try container.encode(packFloat32(centroid), forKey: .centroid)
    try container.encode(gallery.map(packFloat32), forKey: .gallery)
    try container.encodeIfPresent(genuineFloor, forKey: .genuineFloor)
    try container.encodeIfPresent(genuineSpread, forKey: .genuineSpread)
    try container.encode(sampleCount, forKey: .sampleCount)
  }
}

enum OwnerFaceProfileCodec {
  static func encode(_ profile: OwnerFaceProfile) -> Data? {
    try? JSONEncoder().encode(profile)
  }

  /// Reads v2 packed profiles, v1 JSON profiles, and the original bare `[Double]` embedding.
  static func decode(_ data: Data) -> OwnerFaceProfile? {
    if let profile = try? JSONDecoder().decode(OwnerFaceProfile.self, from: data) { return profile }
    guard let legacy = try? JSONDecoder().decode([Double].self, from: data), !legacy.isEmpty else { return nil }
    return OwnerFaceProfile(centroid: legacy, gallery: [legacy], sampleCount: 1, version: 0)
  }
}

/// Greedy farthest-point selection: each pick is the sample least similar to everything already chosen.
func selectDiverseGallery(_ embeddings: [[Double]], maxCount: Int = 8, seedIndex: Int = 0) -> [[Double]] {
  let normalized = embeddings.filter { !$0.isEmpty }.map(l2Normalized)
  guard !normalized.isEmpty, maxCount > 0 else { return [] }
  let seed = normalized.indices.contains(seedIndex) ? seedIndex : 0
  var selected = [normalized[seed]]
  var remaining = normalized
  remaining.remove(at: seed)
  var nearest = remaining.map { dot($0, selected[0]) }
  while selected.count < maxCount, !remaining.isEmpty {
    guard let bestIndex = nearest.indices.min(by: { nearest[$0] < nearest[$1] }) else { break }
    if 1 - nearest[bestIndex] < 0.0005, selected.count >= 2 { break }
    let pick = remaining.remove(at: bestIndex)
    nearest.remove(at: bestIndex)
    selected.append(pick)
    for index in remaining.indices { nearest[index] = max(nearest[index], dot(remaining[index], pick)) }
  }
  return selected
}

func buildOwnerFaceProfile(samples: [EnrollmentSample], galleryCount: Int = 8) -> OwnerFaceProfile? {
  let usable = samples.filter { !$0.embedding.isEmpty }
  guard let dimension = usable.first?.embedding.count, usable.allSatisfy({ $0.embedding.count == dimension }) else {
    return nil
  }
  let embeddings = usable.map { l2Normalized($0.embedding) }
  let weights = usable.map { min(1, max(0.2, $0.quality)) }
  guard let centroid = weightedAverageEmbeddings(embeddings, weights: weights) else { return nil }

  var floor: Double?
  var spread: Double?
  if embeddings.count >= 3 {
    let similarities = embeddings.indices.compactMap { index -> Double? in
      var others = embeddings
      var otherWeights = weights
      others.remove(at: index)
      otherWeights.remove(at: index)
      return weightedAverageEmbeddings(others, weights: otherWeights).map { dot(embeddings[index], $0) }
    }
    let mean = similarities.reduce(0, +) / Double(similarities.count)
    floor = similarities.min()
    spread = (similarities.reduce(0) { $0 + ($1 - mean) * ($1 - mean) } / Double(similarities.count)).squareRoot()
  }
  let seed = weights.indices.max(by: { weights[$0] < weights[$1] }) ?? 0
  return OwnerFaceProfile(
    centroid: centroid,
    gallery: selectDiverseGallery(embeddings, maxCount: galleryCount, seedIndex: seed),
    genuineFloor: floor,
    genuineSpread: spread,
    sampleCount: embeddings.count
  )
}

func buildOwnerFaceProfile(embeddings: [[Double]]) -> OwnerFaceProfile? {
  buildOwnerFaceProfile(samples: embeddings.map { EnrollmentSample(embedding: $0, quality: 1) })
}

/// Never loosens the configured threshold. A tight enrollment raises it a little, so a look-alike that only just clears the base threshold still fails.
func effectiveThreshold(base: Double, profile: OwnerFaceProfile) -> Double {
  guard let floor = profile.genuineFloor, floor.isFinite else { return base }
  return min(base + 0.04, max(base, floor - 0.15))
}

struct FaceMatchScore: Equatable {
  var centroidScore: Double
  var top2GalleryMean: Double
  var combinedScore: Double

  func passes(threshold: Double) -> Bool {
    centroidScore >= threshold && combinedScore >= threshold + 0.015
  }

  func isBorderline(threshold: Double) -> Bool {
    centroidScore > threshold - 0.05 && combinedScore < threshold + 0.05
  }
}

func faceMatchScore(candidate: [Double], profile: OwnerFaceProfile) -> FaceMatchScore {
  let normalized = l2Normalized(candidate)
  let centroidScore = normalized.count == profile.centroid.count ? dot(normalized, profile.centroid) : 0
  let galleryScores = profile.gallery
    .filter { $0.count == normalized.count }
    .map { dot(normalized, $0) }
    .sorted(by: >)
  let topCount = min(2, galleryScores.count)
  let top2Mean = topCount == 0 ? centroidScore : galleryScores.prefix(topCount).reduce(0, +) / Double(topCount)
  return FaceMatchScore(
    centroidScore: centroidScore,
    top2GalleryMean: top2Mean,
    combinedScore: 0.5 * centroidScore + 0.5 * top2Mean
  )
}

struct MatchFrame {
  var embedding: [Double]
  var score: FaceMatchScore
}

/// Strict consensus: every frame in the window clears the dual gate, and the frames agree with each other.
/// Frames that disagree (a swapped photo, a morph, a flickering replay) fail even when each one alone scores well.
func matchWindowConfidence(
  _ frames: [MatchFrame],
  threshold: Double,
  required: Int = 2,
  minConsistency: Double = 0.80
) -> Double? {
  guard required > 0, frames.count >= required else { return nil }
  let window = Array(frames.suffix(required))
  guard window.allSatisfy({ $0.score.passes(threshold: threshold) }) else { return nil }
  for i in window.indices {
    for j in window.indices where j > i {
      if cosineSimilarity(window[i].embedding, window[j].embedding) < minConsistency { return nil }
    }
  }
  return window.map(\.score.combinedScore).min()
}

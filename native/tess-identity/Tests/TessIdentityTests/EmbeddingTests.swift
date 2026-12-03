import CoreVideo
import Foundation
import Testing
@testable import t3_identity

@Suite struct EmbeddingTests {
  @Test func horizontalFlipMirrorsEveryRowForTTA() throws {
    let buffer = try makeBuffer(width: 112, height: 112)
    withPixels(buffer) { base, rowBytes in
      memset(base, 0, rowBytes * 112)
      for (offset, value) in [10, 20, 30, 255].enumerated() {
        base.advanced(by: 5 * rowBytes + offset).storeBytes(of: UInt8(value), as: UInt8.self)
      }
    }
    let flipped = try CoreMLFaceEmbedder.horizontallyFlippedPixelBuffer(buffer)
    withPixels(flipped) { base, rowBytes in
      let mirrored = 5 * rowBytes + 111 * 4
      #expect((0..<4).map { base.load(fromByteOffset: mirrored + $0, as: UInt8.self) } == [10, 20, 30, 255])
      #expect(base.load(fromByteOffset: 5 * rowBytes, as: UInt8.self) == 0)
    }
  }

  @Test func profileCodecPacksV2AndReadsV1AndLegacyEmbeddings() throws {
    let gallery = (0..<8).map { unitVector(512, angle: Double($0) * 0.1, axis: $0 + 1) }
    let profile = try #require(buildOwnerFaceProfile(embeddings: gallery))
    let data = try #require(OwnerFaceProfileCodec.encode(profile))
    #expect(data.count < 32_000)
    let decoded = try #require(OwnerFaceProfileCodec.decode(data))
    #expect(decoded.version == OwnerFaceProfile.currentVersion)
    #expect(decoded.gallery.count == profile.gallery.count)
    #expect(cosineSimilarity(decoded.centroid, profile.centroid) > 0.999_999)
    #expect(decoded.genuineFloor != nil)

    let v1 = try JSONSerialization.data(withJSONObject: ["version": 1, "centroid": [0.6, 0.8], "gallery": [[1.0, 0.0], [0.0, 1.0]]])
    let migratedV1 = try #require(OwnerFaceProfileCodec.decode(v1))
    #expect(migratedV1.gallery.count == 2)
    #expect(migratedV1.genuineFloor == nil)

    let legacy = try JSONEncoder().encode([3.0, 4.0])
    let migratedLegacy = try #require(OwnerFaceProfileCodec.decode(legacy))
    #expect(migratedLegacy.centroid == [0.6, 0.8])
    #expect(migratedLegacy.gallery.count == 1)
    #expect(OwnerFaceProfileCodec.decode(Data("garbage".utf8)) == nil)
  }

  @Test func galleryKeepsTheMostDistinctPosesUpToEight() {
    let embeddings = (0..<16).map { unitVector(4, angle: Double($0) * 0.05) }
    let gallery = selectDiverseGallery(embeddings, maxCount: 8)
    #expect(gallery.count == 8)
    #expect(gallery.contains { cosineSimilarity($0, embeddings[0]) > 0.999_999 })
    #expect(gallery.contains { cosineSimilarity($0, embeddings[15]) > 0.999_999 })
    let duplicates = Array(repeating: unitVector(4, angle: 0), count: 6) + [unitVector(4, angle: 0.5)]
    #expect(selectDiverseGallery(duplicates, maxCount: 8).count == 2)
  }

  @Test func qualityWeightingAndLeaveOneOutGenuineStatistics() throws {
    let samples = [
      EnrollmentSample(embedding: unitVector(8, angle: 0.00), quality: 1.0),
      EnrollmentSample(embedding: unitVector(8, angle: 0.05), quality: 0.9),
      EnrollmentSample(embedding: unitVector(8, angle: 0.10), quality: 0.9),
      EnrollmentSample(embedding: unitVector(8, angle: 0.60), quality: 0.2),
    ]
    let profile = try #require(buildOwnerFaceProfile(samples: samples))
    let unweighted = try #require(averageEmbeddings(samples.map(\.embedding)))
    #expect(cosineSimilarity(profile.centroid, samples[0].embedding) > cosineSimilarity(unweighted, samples[0].embedding))
    let floor = try #require(profile.genuineFloor)
    #expect(floor < 0.9)
    #expect(profile.sampleCount == 4)
  }

  @Test func adaptiveThresholdOnlyTightens() {
    let tight = OwnerFaceProfile(centroid: [1, 0], gallery: [[1, 0]], genuineFloor: 0.95, genuineSpread: 0.01)
    let loose = OwnerFaceProfile(centroid: [1, 0], gallery: [[1, 0]], genuineFloor: 0.60, genuineSpread: 0.08)
    let legacy = OwnerFaceProfile(centroid: [1, 0], gallery: [[1, 0]])
    #expect(abs(effectiveThreshold(base: 0.68, profile: tight) - 0.72) < 1e-12)
    #expect(effectiveThreshold(base: 0.68, profile: loose) == 0.68)
    #expect(effectiveThreshold(base: 0.68, profile: legacy) == 0.68)
  }

  @Test func dualGateRejectsACloseMatchToOnlyOneEnrolledAngle() {
    let profile = OwnerFaceProfile(centroid: [0.55, 0.45], gallery: [[1.0, 0.0], [0.0, 1.0]])
    let closeToOneAngle = faceMatchScore(candidate: [1, 0.02], profile: profile)
    #expect(closeToOneAngle.top2GalleryMean > 0.5)
    #expect(closeToOneAngle.passes(threshold: 0.68) == false)
    let owner = OwnerFaceProfile(centroid: [1, 0.1], gallery: [[1, 0.05], [1, 0.15]])
    #expect(faceMatchScore(candidate: [1, 0.1], profile: owner).passes(threshold: 0.68))
  }

  @Test func consensusWindowNeedsEveryFrameAndSelfConsistency() {
    let owner = OwnerFaceProfile(centroid: unitVector(3, angle: 0), gallery: [unitVector(3, angle: 0.05), unitVector(3, angle: -0.05)])
    func frame(_ embedding: [Double]) -> MatchFrame { MatchFrame(embedding: embedding, score: faceMatchScore(candidate: embedding, profile: owner)) }
    let good = [frame(unitVector(3, angle: 0.02)), frame(unitVector(3, angle: 0.03))]
    #expect(matchWindowConfidence(good, threshold: 0.68) != nil)
    #expect(matchWindowConfidence([good[0]], threshold: 0.68) == nil)
    let weakLast = [good[0], frame(unitVector(3, angle: 0.9))]
    #expect(matchWindowConfidence(weakLast, threshold: 0.68) == nil)
    let flicker = [frame(unitVector(3, angle: 0.5, axis: 1)), frame(unitVector(3, angle: 0.5, axis: 2))]
    #expect(flicker.allSatisfy { $0.score.centroidScore >= 0.68 })
    #expect(matchWindowConfidence(flicker, threshold: 0.68, minConsistency: 0.80) == nil)
  }
}

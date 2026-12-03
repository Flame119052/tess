import CoreGraphics
import CoreVideo
import Foundation
import ImageIO
import Testing
@testable import t3_identity

private let localModelPath = ProcessInfo.processInfo.environment["T3_IDENTITY_MODEL_PATH"] ?? CoreMLFaceEmbedder.glanceModelPath
private let faceFixtures = ProcessInfo.processInfo.environment["T3_IDENTITY_FACE_FIXTURES"]

private func loadFrame(_ url: URL, maxPixelSize: Int = 640) throws -> CVPixelBuffer {
  let source = try #require(CGImageSourceCreateWithURL(url as CFURL, nil))
  let options = [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
  ] as CFDictionary
  let image = try #require(CGImageSourceCreateThumbnailAtIndex(source, 0, options))
  let buffer = try makeBuffer(width: image.width, height: image.height)
  try withPixels(buffer) { base, rowBytes in
    let context = try #require(CGContext(
      data: base,
      width: image.width,
      height: image.height,
      bitsPerComponent: 8,
      bytesPerRow: rowBytes,
      space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    ))
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
  }
  return buffer
}

/// Runs only where a local ArcFace model exists (read in place, never copied).
@Suite(.enabled(if: FileManager.default.fileExists(atPath: localModelPath)))
struct ModelIntegrationTests {
  @Test func localArcFaceContractIsValidatedAtLoad() throws {
    let embedder = try CoreMLFaceEmbedder(modelPath: localModelPath, stateDir: nil)
    #expect(embedder.contract.embeddingDimension == 512)
    #expect(embedder.contract.inputName == "input_image")
    #expect(embedder.contract.outputName == "embedding")
    #expect(embedder.contract.input == .image(pixelFormat: kCVPixelFormatType_32BGRA))
  }

  /// Core ML must read the buffer's real channel order: the same RGB content as ARGB embeds identically,
  /// while swapping red and blue changes the embedding.
  @Test func coreMLHonorsTheBufferChannelOrder() throws {
    let embedder = try CoreMLFaceEmbedder(modelPath: localModelPath, stateDir: nil)
    let bgra = try makeBuffer(width: 112, height: 112)
    let argb = try makeBuffer(width: 112, height: 112, format: kCVPixelFormatType_32ARGB)
    let swapped = try makeBuffer(width: 112, height: 112)
    func color(_ x: Int, _ y: Int) -> (UInt8, UInt8, UInt8) {
      (UInt8((x * 2 + y) & 0xff), UInt8((40 + y * 2) & 0xff), UInt8((200 - x) & 0xff))
    }
    withPixels(bgra) { base, rowBytes in
      for y in 0..<112 {
        for x in 0..<112 {
          let (r, g, b) = color(x, y)
          for (offset, value) in [b, g, r, 255].enumerated() { base.storeBytes(of: value, toByteOffset: y * rowBytes + x * 4 + offset, as: UInt8.self) }
        }
      }
    }
    withPixels(argb) { base, rowBytes in
      for y in 0..<112 {
        for x in 0..<112 {
          let (r, g, b) = color(x, y)
          for (offset, value) in [255, r, g, b].enumerated() { base.storeBytes(of: value, toByteOffset: y * rowBytes + x * 4 + offset, as: UInt8.self) }
        }
      }
    }
    withPixels(swapped) { base, rowBytes in
      for y in 0..<112 {
        for x in 0..<112 {
          let (r, g, b) = color(x, y)
          for (offset, value) in [r, g, b, 255].enumerated() { base.storeBytes(of: value, toByteOffset: y * rowBytes + x * 4 + offset, as: UInt8.self) }
        }
      }
    }
    let reference = try embedder.embed(bgra)
    #expect(cosineSimilarity(reference, try embedder.embed(argb)) > 0.999)
    #expect(cosineSimilarity(reference, try embedder.embed(swapped)) < 0.99)
  }

  /// Opt-in accuracy check on real portraits: set T3_IDENTITY_FACE_FIXTURES to a folder of `<person>_<anything>.jpg`.
  @Test(.enabled(if: faceFixtures != nil))
  func realPortraitsSeparateGenuinePairsFromImpostors() throws {
    let folder = URL(fileURLWithPath: try #require(faceFixtures))
    let analyzer = FrameAnalyzer(embedder: try CoreMLFaceEmbedder(modelPath: localModelPath, stateDir: nil))
    let files = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
      .filter { ["jpg", "jpeg", "png"].contains($0.pathExtension.lowercased()) }
      .sorted { $0.lastPathComponent < $1.lastPathComponent }
    var embeddings: [(person: String, name: String, plain: [Double], flipped: [Double])] = []
    for file in files {
      let frame = try loadFrame(file)
      let plain = analyzer.analyze(frame, timestamp: 0, flipAveraged: false)
      let flipped = analyzer.analyze(frame, timestamp: 0, flipAveraged: true)
      guard let plainEmbedding = plain.observation.embedding, let flippedEmbedding = flipped.observation.embedding else {
        Issue.record("\(file.lastPathComponent): \(plain.observation.rejection ?? "no embedding")")
        continue
      }
      let person = String(file.deletingPathExtension().lastPathComponent.split(separator: "_").first ?? "")
      embeddings.append((person, file.lastPathComponent, plainEmbedding, flippedEmbedding))
    }
    var genuine: [(Double, Double)] = []
    var impostor: [(Double, Double)] = []
    for i in embeddings.indices {
      for j in embeddings.indices where j > i {
        let pair = (cosineSimilarity(embeddings[i].plain, embeddings[j].plain), cosineSimilarity(embeddings[i].flipped, embeddings[j].flipped))
        print("pair \(embeddings[i].name) ~ \(embeddings[j].name): plain \(String(format: "%.3f", pair.0)) flip-avg \(String(format: "%.3f", pair.1))")
        if embeddings[i].person == embeddings[j].person { genuine.append(pair) } else { impostor.append(pair) }
      }
    }
    if let first = files.first {
      let frame = try loadFrame(first)
      let timings = (0..<20).map { _ -> Double in
        let start = DispatchTime.now()
        _ = analyzer.analyze(frame, timestamp: 0, flipAveraged: false)
        return Double(DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000
      }.sorted()
      print("full frame analysis (Vision + align + attack checks + embedding): p50 \(String(format: "%.2f", timings[10])) ms")
    }
    try #require(!genuine.isEmpty && !impostor.isEmpty)
    let plainMargin = genuine.map(\.0).min()! - impostor.map(\.0).max()!
    let flippedMargin = genuine.map(\.1).min()! - impostor.map(\.1).max()!
    print("genuine-impostor margin: plain \(String(format: "%.3f", plainMargin)) flip-avg \(String(format: "%.3f", flippedMargin))")
    #expect(plainMargin > 0)
    #expect(flippedMargin > 0)
    #expect(impostor.map(\.1).max()! < 0.5)
  }
}

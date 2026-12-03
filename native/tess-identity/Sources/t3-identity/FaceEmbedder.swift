import Accelerate
import CoreImage
import CoreML
import CoreVideo
import Foundation
import Metal

enum FaceEmbedderError: Error, Equatable {
  case modelMissing
  case invalidModel(String)
  case embeddingUnavailable
}

enum ArcFaceTensorLayout: String {
  case nchw
  case nhwc
}

/// Byte offsets of red, green and blue inside one 4-byte pixel.
struct PixelChannels: Equatable {
  var red: Int
  var green: Int
  var blue: Int

  init?(pixelFormat: OSType) {
    switch pixelFormat {
    case kCVPixelFormatType_32BGRA: (red, green, blue) = (2, 1, 0)
    case kCVPixelFormatType_32ARGB: (red, green, blue) = (1, 2, 3)
    default: return nil
    }
  }
}

func fourCC(_ value: OSType) -> String {
  String(bytes: [24, 16, 8, 0].map { UInt8((value >> $0) & 0xff) }, encoding: .ascii) ?? "\(value)"
}

/// What the face model expects, validated once at load. Image models take raw pixels and normalize inside the graph
/// (Glance's w600k_mbf scales by 1/127.5 and subtracts 1). Tensor models get InsightFace's RGB `(x − 127.5) / 127.5`.
struct FaceModelContract: Equatable {
  enum Input: Equatable {
    case image(pixelFormat: OSType)
    case tensor(layout: ArcFaceTensorLayout, dataType: MLMultiArrayDataType)
  }

  var inputName: String
  var input: Input
  var outputName: String
  var embeddingDimension: Int

  var renderPixelFormat: OSType {
    if case .image(let pixelFormat) = input { return pixelFormat }
    return kCVPixelFormatType_32BGRA
  }

  var summary: [String: Any] {
    var object: [String: Any] = ["inputName": inputName, "outputName": outputName, "embeddingDimension": embeddingDimension]
    switch input {
    case .image(let pixelFormat):
      object["input"] = "image"
      object["pixelFormat"] = fourCC(pixelFormat)
    case .tensor(let layout, let dataType):
      object["input"] = "tensor"
      object["layout"] = layout.rawValue
      object["dataType"] = dataType == .float16 ? "float16" : "float32"
    }
    return object
  }

  static func resolve(_ description: MLModelDescription) throws -> FaceModelContract {
    let inputs = description.inputDescriptionsByName
    guard inputs.count == 1, let (inputName, input) = inputs.first else {
      throw FaceEmbedderError.invalidModel("expected exactly one input")
    }
    let resolvedInput: Input
    switch input.type {
    case .image:
      guard let constraint = input.imageConstraint,
        constraint.pixelsWide == arcFaceInputSize, constraint.pixelsHigh == arcFaceInputSize
      else { throw FaceEmbedderError.invalidModel("image input must be 112x112") }
      guard PixelChannels(pixelFormat: constraint.pixelFormatType) != nil else {
        throw FaceEmbedderError.invalidModel("unsupported pixel format \(fourCC(constraint.pixelFormatType))")
      }
      resolvedInput = .image(pixelFormat: constraint.pixelFormatType)
    case .multiArray:
      guard let constraint = input.multiArrayConstraint, [.float32, .float16].contains(constraint.dataType) else {
        throw FaceEmbedderError.invalidModel("tensor input must be float32 or float16")
      }
      switch constraint.shape.map(\.intValue) {
      case [1, 3, 112, 112]: resolvedInput = .tensor(layout: .nchw, dataType: constraint.dataType)
      case [1, 112, 112, 3]: resolvedInput = .tensor(layout: .nhwc, dataType: constraint.dataType)
      default: throw FaceEmbedderError.invalidModel("tensor input must be 1x3x112x112 or 1x112x112x3")
      }
    default:
      throw FaceEmbedderError.invalidModel("unsupported input type")
    }
    let outputs = description.outputDescriptionsByName.filter { $0.value.type == .multiArray }
    let chosen = outputs.first { $0.key == "embedding" } ?? (outputs.count == 1 ? outputs.first : nil)
    guard let (outputName, output) = chosen else { throw FaceEmbedderError.invalidModel("no embedding output") }
    let dimension = output.multiArrayConstraint?.shape.map(\.intValue).reduce(1, *) ?? 0
    guard (64...4096).contains(dimension) else { throw FaceEmbedderError.invalidModel("embedding size \(dimension)") }
    return FaceModelContract(inputName: inputName, input: resolvedInput, outputName: outputName, embeddingDimension: dimension)
  }
}

private func milliseconds(since start: DispatchTime) -> Double {
  Double(DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000
}

final class CoreMLFaceEmbedder {
  static let glanceModelPath = "/Applications/Glance.app/Contents/Resources/ArcFace.mlmodelc"

  /// Color management off: camera bytes reach the model untouched, like InsightFace's `cv2.warpAffine` on raw pixels.
  static let renderContext: CIContext = {
    let options: [CIContextOption: Any] = [
      .workingColorSpace: NSNull(),
      .outputColorSpace: NSNull(),
      .cacheIntermediates: false,
    ]
    if let device = MTLCreateSystemDefaultDevice() { return CIContext(mtlDevice: device, options: options) }
    return CIContext(options: options)
  }()

  let modelPath: String
  let contract: FaceModelContract
  let channels: PixelChannels
  let loadMilliseconds: Double
  private(set) var warmupMilliseconds = 0.0
  private let model: MLModel
  private let pool: CVPixelBufferPool

  static func candidateModelPaths(modelPath: String?, stateDir: String?) -> [String] {
    var candidates: [String] = []
    if let modelPath, !modelPath.isEmpty { candidates.append(modelPath) }
    if let stateDir, !stateDir.isEmpty {
      for name in ["face-embedding", "arcface", "ArcFace"] {
        candidates.append((stateDir as NSString).appendingPathComponent("identity/\(name).mlmodelc"))
      }
    }
    candidates.append(glanceModelPath)
    var seen = Set<String>()
    return candidates.filter { seen.insert($0).inserted }
  }

  static func resolvedModelPath(modelPath: String?, stateDir: String?) -> String? {
    candidateModelPaths(modelPath: modelPath, stateDir: stateDir).first { FileManager.default.fileExists(atPath: $0) }
  }

  static func makePool(pixelFormat: OSType) throws -> CVPixelBufferPool {
    let attributes: [String: Any] = [
      kCVPixelBufferPixelFormatTypeKey as String: pixelFormat,
      kCVPixelBufferWidthKey as String: arcFaceInputSize,
      kCVPixelBufferHeightKey as String: arcFaceInputSize,
      kCVPixelBufferIOSurfacePropertiesKey as String: [:],
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    var pool: CVPixelBufferPool?
    guard CVPixelBufferPoolCreate(kCFAllocatorDefault, [kCVPixelBufferPoolMinimumBufferCountKey: 4] as CFDictionary, attributes as CFDictionary, &pool) == kCVReturnSuccess,
      let pool
    else { throw FaceEmbedderError.embeddingUnavailable }
    return pool
  }

  init(modelPath: String?, stateDir: String?, warmUp: Bool = true) throws {
    guard let path = Self.resolvedModelPath(modelPath: modelPath, stateDir: stateDir) else {
      throw FaceEmbedderError.modelMissing
    }
    let started = DispatchTime.now()
    let configuration = MLModelConfiguration()
    configuration.computeUnits = .cpuAndNeuralEngine
    do {
      model = try MLModel(contentsOf: URL(fileURLWithPath: path), configuration: configuration)
    } catch {
      throw FaceEmbedderError.invalidModel("load failed")
    }
    contract = try FaceModelContract.resolve(model.modelDescription)
    guard let channels = PixelChannels(pixelFormat: contract.renderPixelFormat) else {
      throw FaceEmbedderError.invalidModel("unsupported pixel format")
    }
    self.channels = channels
    pool = try Self.makePool(pixelFormat: contract.renderPixelFormat)
    self.modelPath = path
    loadMilliseconds = milliseconds(since: started)
    if warmUp {
      let warmStart = DispatchTime.now()
      _ = try embed(makeFaceBuffer())
      warmupMilliseconds = milliseconds(since: warmStart)
    }
  }

  func makeFaceBuffer() throws -> CVPixelBuffer {
    var buffer: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &buffer) == kCVReturnSuccess, let buffer else {
      throw FaceEmbedderError.embeddingUnavailable
    }
    return buffer
  }

  /// Exact five-point similarity warp onto the ArcFace template, rendered on the GPU straight into an IOSurface the model reads.
  static func renderAlignedFace(from pixelBuffer: CVPixelBuffer, landmarks: FaceLandmarkPoints, into output: CVPixelBuffer) throws -> CVPixelBuffer {
    guard let transform = arcFaceAlignment(landmarks) else { throw FaceEmbedderError.embeddingUnavailable }
    let image = CIImage(cvPixelBuffer: pixelBuffer).transformed(by: transform.cgAffineTransform)
    renderContext.render(
      image,
      to: output,
      bounds: CGRect(x: 0, y: 0, width: arcFaceInputSize, height: arcFaceInputSize),
      colorSpace: nil
    )
    return output
  }

  func alignedFace(from pixelBuffer: CVPixelBuffer, landmarks: FaceLandmarkPoints) throws -> CVPixelBuffer {
    try Self.renderAlignedFace(from: pixelBuffer, landmarks: landmarks, into: makeFaceBuffer())
  }

  func flippedFace(_ source: CVPixelBuffer) throws -> CVPixelBuffer {
    try Self.horizontallyFlipped(source, into: makeFaceBuffer())
  }

  static func horizontallyFlipped(_ source: CVPixelBuffer, into output: CVPixelBuffer) throws -> CVPixelBuffer {
    guard CVPixelBufferGetWidth(source) == CVPixelBufferGetWidth(output),
      CVPixelBufferGetHeight(source) == CVPixelBufferGetHeight(output)
    else { throw FaceEmbedderError.embeddingUnavailable }
    CVPixelBufferLockBaseAddress(source, .readOnly)
    CVPixelBufferLockBaseAddress(output, [])
    defer {
      CVPixelBufferUnlockBaseAddress(source, .readOnly)
      CVPixelBufferUnlockBaseAddress(output, [])
    }
    guard let sourceBase = CVPixelBufferGetBaseAddress(source), let outputBase = CVPixelBufferGetBaseAddress(output) else {
      throw FaceEmbedderError.embeddingUnavailable
    }
    let height = vImagePixelCount(CVPixelBufferGetHeight(source))
    let width = vImagePixelCount(CVPixelBufferGetWidth(source))
    var sourceImage = vImage_Buffer(data: sourceBase, height: height, width: width, rowBytes: CVPixelBufferGetBytesPerRow(source))
    var outputImage = vImage_Buffer(data: outputBase, height: height, width: width, rowBytes: CVPixelBufferGetBytesPerRow(output))
    guard vImageHorizontalReflect_ARGB8888(&sourceImage, &outputImage, vImage_Flags(kvImageNoFlags)) == kvImageNoError else {
      throw FaceEmbedderError.embeddingUnavailable
    }
    return output
  }

  static func horizontallyFlippedPixelBuffer(_ source: CVPixelBuffer) throws -> CVPixelBuffer {
    var output: CVPixelBuffer?
    guard CVPixelBufferCreate(
      kCFAllocatorDefault,
      CVPixelBufferGetWidth(source),
      CVPixelBufferGetHeight(source),
      CVPixelBufferGetPixelFormatType(source),
      nil,
      &output
    ) == kCVReturnSuccess, let output else { throw FaceEmbedderError.embeddingUnavailable }
    return try horizontallyFlipped(source, into: output)
  }

  func presentationSignals(_ face: CVPixelBuffer) -> PresentationSignals {
    CVPixelBufferLockBaseAddress(face, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(face, .readOnly) }
    guard let base = CVPixelBufferGetBaseAddress(face) else { return PresentationSignals() }
    let bytesPerRow = CVPixelBufferGetBytesPerRow(face)
    let height = CVPixelBufferGetHeight(face)
    return measurePresentation(
      bytes: UnsafeRawBufferPointer(start: base, count: bytesPerRow * height),
      width: CVPixelBufferGetWidth(face),
      height: height,
      bytesPerRow: bytesPerRow,
      redOffset: channels.red,
      greenOffset: channels.green,
      blueOffset: channels.blue
    )
  }

  private func tensor(from face: CVPixelBuffer, layout: ArcFaceTensorLayout, dataType: MLMultiArrayDataType) throws -> MLMultiArray {
    let shape: [NSNumber] = layout == .nchw ? [1, 3, 112, 112] : [1, 112, 112, 3]
    let array = try MLMultiArray(shape: shape, dataType: dataType)
    CVPixelBufferLockBaseAddress(face, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(face, .readOnly) }
    guard let base = CVPixelBufferGetBaseAddress(face) else { throw FaceEmbedderError.embeddingUnavailable }
    let rowBytes = CVPixelBufferGetBytesPerRow(face)
    let strides = array.strides.map(\.intValue)
    let offsets = [channels.red, channels.green, channels.blue]
    let float32 = dataType == .float32 ? array.dataPointer.bindMemory(to: Float32.self, capacity: array.count) : nil
    for y in 0..<arcFaceInputSize {
      for x in 0..<arcFaceInputSize {
        for channel in 0..<3 {
          let byte = base.load(fromByteOffset: y * rowBytes + x * 4 + offsets[channel], as: UInt8.self)
          let value = Float32(byte) / 127.5 - 1
          let index = layout == .nchw
            ? channel * strides[1] + y * strides[2] + x * strides[3]
            : y * strides[1] + x * strides[2] + channel * strides[3]
          if let float32 { float32[index] = value } else { array[index] = NSNumber(value: value) }
        }
      }
    }
    return array
  }

  private func featureProvider(for face: CVPixelBuffer) throws -> MLFeatureProvider {
    let value: MLFeatureValue
    switch contract.input {
    case .image:
      value = MLFeatureValue(pixelBuffer: face)
    case .tensor(let layout, let dataType):
      value = MLFeatureValue(multiArray: try tensor(from: face, layout: layout, dataType: dataType))
    }
    return try MLDictionaryFeatureProvider(dictionary: [contract.inputName: value])
  }

  static func values(of array: MLMultiArray) -> [Double] {
    let count = array.count
    let contiguous = array.strides.last?.intValue == 1 && array.shape.dropLast().allSatisfy { $0.intValue == 1 }
    guard contiguous else { return (0..<count).map { array[$0].doubleValue } }
    return array.withUnsafeBytes { raw in
      switch array.dataType {
      #if arch(arm64)
      case .float16:
        return (0..<count).map { Double(Float16(bitPattern: raw.load(fromByteOffset: $0 * 2, as: UInt16.self))) }
      #endif
      case .float32:
        return (0..<count).map { Double(raw.load(fromByteOffset: $0 * 4, as: Float32.self)) }
      case .double:
        return (0..<count).map { raw.load(fromByteOffset: $0 * 8, as: Double.self) }
      default:
        return (0..<count).map { array[$0].doubleValue }
      }
    }
  }

  /// One batched prediction for every face (original + mirror share a single ANE dispatch).
  func embeddings(for faces: [CVPixelBuffer]) throws -> [[Double]] {
    guard !faces.isEmpty else { return [] }
    let batch = try model.predictions(fromBatch: MLArrayBatchProvider(array: faces.map(featureProvider)))
    return try (0..<batch.count).map { index in
      guard let array = batch.features(at: index).featureValue(for: contract.outputName)?.multiArrayValue else {
        throw FaceEmbedderError.embeddingUnavailable
      }
      let values = Self.values(of: array)
      guard values.count == contract.embeddingDimension, values.allSatisfy(\.isFinite) else {
        throw FaceEmbedderError.embeddingUnavailable
      }
      return l2Normalized(values)
    }
  }

  func embed(_ face: CVPixelBuffer) throws -> [Double] {
    guard let embedding = try embeddings(for: [face]).first else { throw FaceEmbedderError.embeddingUnavailable }
    return embedding
  }

  /// Horizontal-flip test-time augmentation: the mean of the face and its mirror cancels left/right lighting and pose bias.
  func embedFlipAveraged(_ face: CVPixelBuffer) throws -> [Double] {
    let pair = try embeddings(for: [face, flippedFace(face)])
    guard let averaged = averageEmbeddings(pair) else { throw FaceEmbedderError.embeddingUnavailable }
    return averaged
  }
}

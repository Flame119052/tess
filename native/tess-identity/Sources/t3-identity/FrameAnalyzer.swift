import CoreGraphics
import CoreVideo
import Foundation
import Vision

func dominantFaceRejection(faceAreas: [Double]) -> String? {
  let sorted = faceAreas.sorted(by: >)
  guard let largest = sorted.first, largest > 0 else { return "no_face" }
  if largest < 0.03 { return "face_too_small" }
  if sorted.count > 1, sorted[1] / largest >= 0.40 { return "multiple_faces" }
  return nil
}

func qualityPoseRejection(captureQuality: Double?, yaw: Double?, roll: Double?) -> String? {
  if let captureQuality, captureQuality < 0.30 { return "poor_quality" }
  if let yaw, abs(yaw) > 0.50 { return "extreme_pose" }
  if let roll, abs(roll) > 0.40 { return "extreme_pose" }
  return nil
}

private func unit(_ vector: Point2D) -> Point2D? {
  let length = (vector.x * vector.x + vector.y * vector.y).squareRoot()
  return length > 1e-9 ? vector * (1 / length) : nil
}

private func project(_ point: Point2D, on axis: Point2D) -> Double { point.x * axis.x + point.y * axis.y }

/// Eye aperture (height / width) measured along the eye line, so head roll does not fake a blink.
func eyeOpenness(_ contour: [Point2D], eyeAxis: Point2D) -> Double? {
  guard contour.count >= 6, let along = unit(eyeAxis) else { return nil }
  let across = Point2D(x: -along.y, y: along.x)
  let widths = contour.map { project($0, on: along) }
  let heights = contour.map { project($0, on: across) }
  guard let minWidth = widths.min(), let maxWidth = widths.max(), maxWidth - minWidth > 1e-6,
    let minHeight = heights.min(), let maxHeight = heights.max()
  else { return nil }
  return (maxHeight - minHeight) / (maxWidth - minWidth)
}

/// The five ArcFace points from Vision's 76-point constellation, in bottom-left pixel space.
/// Directions are taken in the face's own frame (eye line and its perpendicular), so they hold under roll.
func fivePointLandmarks(
  leftEyeCenter: Point2D,
  rightEyeCenter: Point2D,
  noseCrest: [Point2D],
  nose: [Point2D],
  outerLips: [Point2D]
) -> FaceLandmarkPoints? {
  let eyes = [leftEyeCenter, rightEyeCenter].sorted { $0.x < $1.x }
  guard let along = unit(eyes[1] - eyes[0]), outerLips.count >= 2 else { return nil }
  let down = Point2D(x: along.y, y: -along.x)
  let noseTip: Point2D
  if let crestTip = noseCrest.max(by: { project($0, on: down) < project($1, on: down) }) {
    noseTip = crestTip
  } else {
    let lowest = nose.sorted { project($0, on: down) > project($1, on: down) }.prefix(3)
    guard let mean = meanPoint(Array(lowest)) else { return nil }
    noseTip = mean
  }
  guard let leftMouth = outerLips.min(by: { project($0, on: along) < project($1, on: along) }),
    let rightMouth = outerLips.max(by: { project($0, on: along) < project($1, on: along) })
  else { return nil }
  return FaceLandmarkPoints(leftEye: eyes[0], rightEye: eyes[1], noseTip: noseTip, leftMouth: leftMouth, rightMouth: rightMouth)
}

struct FrameAnalysis {
  var observation: FrameObservation
  var alignedFace: CVPixelBuffer?
}

/// One `VNImageRequestHandler.perform` per frame runs landmarks and capture quality together; the aligned crop is
/// rendered once and reused for presentation-attack checks, the embedding, and an optional mirrored embedding.
final class FrameAnalyzer {
  let embedder: CoreMLFaceEmbedder
  private let landmarksRequest: VNDetectFaceLandmarksRequest
  private let qualityRequest = VNDetectFaceCaptureQualityRequest()

  init(embedder: CoreMLFaceEmbedder) {
    self.embedder = embedder
    landmarksRequest = VNDetectFaceLandmarksRequest()
    landmarksRequest.revision = VNDetectFaceLandmarksRequestRevision3
    landmarksRequest.constellation = .constellation76Points
  }

  func analyze(_ pixelBuffer: CVPixelBuffer, timestamp: TimeInterval, flipAveraged: Bool) -> FrameAnalysis {
    func rejected(_ reason: String) -> FrameAnalysis {
      FrameAnalysis(observation: FrameObservation(timestamp: timestamp, rejection: reason), alignedFace: nil)
    }
    let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, orientation: .up, options: [:])
    guard (try? handler.perform([landmarksRequest, qualityRequest])) != nil else { return rejected("no_face") }
    let faces = (landmarksRequest.results ?? []).sorted {
      $0.boundingBox.width * $0.boundingBox.height > $1.boundingBox.width * $1.boundingBox.height
    }
    if let rejection = dominantFaceRejection(faceAreas: faces.map { Double($0.boundingBox.width * $0.boundingBox.height) }) {
      return rejected(rejection)
    }
    let face = faces[0]
    let width = CVPixelBufferGetWidth(pixelBuffer)
    let height = CVPixelBufferGetHeight(pixelBuffer)
    func points(_ region: VNFaceLandmarkRegion2D?) -> [Point2D] {
      (region?.normalizedPoints ?? []).map {
        visionLandmarkToPixel($0, faceBox: face.boundingBox, imageWidth: width, imageHeight: height)
      }
    }
    let leftContour = points(face.landmarks?.leftEye)
    let rightContour = points(face.landmarks?.rightEye)
    guard let leftCenter = points(face.landmarks?.leftPupil).first ?? meanPoint(leftContour),
      let rightCenter = points(face.landmarks?.rightPupil).first ?? meanPoint(rightContour),
      let landmarks = fivePointLandmarks(
        leftEyeCenter: leftCenter,
        rightEyeCenter: rightCenter,
        noseCrest: points(face.landmarks?.noseCrest),
        nose: points(face.landmarks?.nose),
        outerLips: points(face.landmarks?.outerLips)
      ),
      let aligned = try? embedder.alignedFace(from: pixelBuffer, landmarks: landmarks)
    else { return rejected("poor_quality") }

    let quality = qualityRequest.results?
      .max { boxOverlap($0.boundingBox, face.boundingBox) < boxOverlap($1.boundingBox, face.boundingBox) }?
      .faceCaptureQuality
      .map(Double.init)
    let eyeAxis = landmarks.rightEye - landmarks.leftEye
    let yaw = face.yaw?.doubleValue
    let roll = face.roll?.doubleValue
    let sample = FaceSample(
      timestamp: timestamp,
      landmarks: landmarks,
      leftEyeOpenness: eyeOpenness(leftContour, eyeAxis: eyeAxis),
      rightEyeOpenness: eyeOpenness(rightContour, eyeAxis: eyeAxis),
      yaw: yaw,
      pitch: face.pitch?.doubleValue,
      roll: roll,
      captureQuality: quality,
      presentation: embedder.presentationSignals(aligned)
    )
    let embedding = try? (flipAveraged ? embedder.embedFlipAveraged(aligned) : embedder.embed(aligned))
    return FrameAnalysis(
      observation: FrameObservation(
        timestamp: timestamp,
        rejection: qualityPoseRejection(captureQuality: quality, yaw: yaw, roll: roll),
        faceBox: face.boundingBox,
        sample: sample,
        embedding: embedding
      ),
      alignedFace: aligned
    )
  }

  /// Re-embed a borderline frame with its mirror, reusing the crop already rendered.
  func refineWithFlip(_ analysis: inout FrameAnalysis) {
    guard let aligned = analysis.alignedFace, let refined = try? embedder.embedFlipAveraged(aligned) else { return }
    analysis.observation.embedding = refined
  }
}

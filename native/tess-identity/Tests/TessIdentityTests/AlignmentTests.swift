import CoreGraphics
import CoreVideo
import Foundation
import Testing
@testable import t3_identity

@Suite struct AlignmentTests {
  @Test func umeyamaRecoversRotationScaleAndTranslation() throws {
    let source = [
      Point2D(x: 10, y: 20), Point2D(x: 40, y: 22), Point2D(x: 25, y: 50),
      Point2D(x: 15, y: 70), Point2D(x: 35, y: 68),
    ]
    let angle = 0.42
    let expected = SimilarityTransform(a: 1.7 * cos(angle), b: 1.7 * sin(angle), tx: 18, ty: -7)
    let recovered = try #require(umeyamaSimilarity(source: source, target: source.map(expected.apply)))
    #expect(abs(recovered.a - expected.a) < 1e-9)
    #expect(abs(recovered.b - expected.b) < 1e-9)
    #expect(abs(recovered.tx - expected.tx) < 1e-9)
    #expect(abs(recovered.ty - expected.ty) < 1e-9)
    #expect(abs(recovered.scale - 1.7) < 1e-9)
    #expect(abs(recovered.rotation - angle) < 1e-9)
  }

  @Test func umeyamaNeverReflectsOrShears() throws {
    let source = arcFaceTemplate
    let mirrored = source.map { Point2D(x: -$0.x, y: $0.y) }
    let fit = try #require(umeyamaSimilarity(source: source, target: mirrored))
    let cg = fit.cgAffineTransform
    #expect(cg.a * cg.d - cg.b * cg.c > 0)
    #expect(abs(cg.a - cg.d) < 1e-12 && abs(cg.b + cg.c) < 1e-12)
  }

  @Test func visionLandmarksConvertFromFaceBoxToPixels() {
    let point = visionLandmarkToPixel(
      CGPoint(x: 0.5, y: 0.25),
      faceBox: CGRect(x: 0.25, y: 0.3, width: 0.4, height: 0.5),
      imageWidth: 640,
      imageHeight: 480
    )
    #expect(abs(point.x - (0.25 + 0.5 * 0.4) * 640) < 1e-9)
    #expect(abs(point.y - (0.3 + 0.25 * 0.5) * 480) < 1e-9)
  }

  @Test func alignmentMapsLandmarksOntoTheArcFaceTemplate() throws {
    let landmarks = affine(frontalLandmarks(scale: 2.4), a: cos(0.3), b: -sin(0.3), c: sin(0.3), d: cos(0.3), tx: 40, ty: -12)
    let transform = try #require(arcFaceAlignment(landmarks))
    for (point, target) in zip(landmarks.ordered, arcFaceTemplateBottomLeft) {
      #expect(transform.apply(point).distance(to: target) < 1e-6)
    }
  }

  /// Draws five dots in a 640×480 frame at a rotated, scaled copy of the template, warps the frame,
  /// and checks every dot lands on its template pixel. This pins the bottom-left/top-left conversions end to end.
  @Test func renderedAlignedCropPutsLandmarksOnTemplatePixels() throws {
    let width = 640
    let height = 480
    let frame = try makeBuffer(width: width, height: height)
    let angle = 12.0 * .pi / 180
    let scale = 2.3
    var centers: [(column: Int, row: Int)] = []
    withPixels(frame) { base, rowBytes in
      memset(base, 0, rowBytes * height)
      for template in arcFaceTemplate {
        let x = scale * (cos(angle) * template.x - sin(angle) * template.y) + 180
        let y = scale * (sin(angle) * template.x + cos(angle) * template.y) + 90
        let column = Int((x - 0.5).rounded())
        let row = Int((y - 0.5).rounded())
        centers.append((column, row))
        for dy in -2...2 {
          for dx in -2...2 {
            let pixel = base.advanced(by: (row + dy) * rowBytes + (column + dx) * 4)
            pixel.storeBytes(of: UInt32(0xffff_ffff), as: UInt32.self)
          }
        }
      }
    }
    let points = centers.map { Point2D(x: Double($0.column) + 0.5, y: Double(height) - (Double($0.row) + 0.5)) }
    let landmarks = FaceLandmarkPoints(leftEye: points[0], rightEye: points[1], noseTip: points[2], leftMouth: points[3], rightMouth: points[4])
    let output = try CoreMLFaceEmbedder.renderAlignedFace(
      from: frame,
      landmarks: landmarks,
      into: makeBuffer(width: arcFaceInputSize, height: arcFaceInputSize)
    )
    try withPixels(output) { base, rowBytes in
      for template in arcFaceTemplate {
        var total = 0.0
        var sumX = 0.0
        var sumY = 0.0
        for row in max(0, Int(template.y) - 6)...min(111, Int(template.y) + 6) {
          for column in max(0, Int(template.x) - 6)...min(111, Int(template.x) + 6) {
            let value = Double(base.load(fromByteOffset: row * rowBytes + column * 4 + 1, as: UInt8.self))
            total += value
            sumX += value * (Double(column) + 0.5)
            sumY += value * (Double(row) + 0.5)
          }
        }
        let found = Point2D(x: sumX / total, y: sumY / total)
        try #require(total > 0)
        #expect(found.distance(to: template) < 0.75, "dot \(template) rendered at \(found)")
      }
    }
  }

  @Test func fivePointExtractionFollowsTheFaceFrameUnderRoll() throws {
    let roll = 25.0 * .pi / 180
    func rotate(_ p: Point2D) -> Point2D {
      Point2D(x: 300 + cos(roll) * p.x - sin(roll) * p.y, y: 200 + sin(roll) * p.x + cos(roll) * p.y)
    }
    let crest = (0..<5).map { rotate(Point2D(x: 0, y: 20 - Double($0) * 5)) }
    let lips = (0..<12).map { index -> Point2D in
      let t = Double(index) / 12 * 2 * .pi
      return rotate(Point2D(x: 22 * cos(t), y: -30 + 7 * sin(t)))
    }
    let landmarks = try #require(fivePointLandmarks(
      leftEyeCenter: rotate(Point2D(x: 30, y: 30)),
      rightEyeCenter: rotate(Point2D(x: -30, y: 30)),
      noseCrest: crest,
      nose: [],
      outerLips: lips
    ))
    #expect(landmarks.leftEye.distance(to: rotate(Point2D(x: -30, y: 30))) < 1e-9)
    #expect(landmarks.noseTip.distance(to: rotate(Point2D(x: 0, y: 0))) < 1e-9)
    #expect(landmarks.leftMouth.distance(to: rotate(Point2D(x: -22, y: -30))) < 1e-9)
    #expect(landmarks.rightMouth.distance(to: rotate(Point2D(x: 22, y: -30))) < 1e-9)
  }

  @Test func eyeOpennessIgnoresHeadRoll() throws {
    let contour = (0..<8).map { index -> Point2D in
      let t = Double(index) / 8 * 2 * .pi
      return Point2D(x: 15 * cos(t), y: 4.5 * sin(t))
    }
    let roll = 0.5
    let rolled = contour.map { Point2D(x: cos(roll) * $0.x - sin(roll) * $0.y, y: sin(roll) * $0.x + cos(roll) * $0.y) }
    let upright = try #require(eyeOpenness(contour, eyeAxis: Point2D(x: 1, y: 0)))
    let tilted = try #require(eyeOpenness(rolled, eyeAxis: Point2D(x: cos(roll), y: sin(roll))))
    #expect(abs(upright - 0.3) < 1e-9)
    #expect(abs(tilted - upright) < 1e-9)
  }

  @Test func noseFaceCoordinatesAreAffineInvariantButSee3DParallax() throws {
    let frontal = frontalLandmarks()
    let base = try #require(frontal.noseFaceCoordinates)
    var generator = SeededGenerator(state: 42)
    for _ in 0..<20 {
      let moved = affine(
        frontal,
        a: Double.random(in: 0.6...1.4, using: &generator),
        b: Double.random(in: -0.4...0.4, using: &generator),
        c: Double.random(in: -0.4...0.4, using: &generator),
        d: Double.random(in: 0.6...1.4, using: &generator),
        tx: Double.random(in: -200...200, using: &generator),
        ty: Double.random(in: -200...200, using: &generator)
      )
      let coordinates = try #require(moved.noseFaceCoordinates)
      #expect(coordinates.distance(to: base) < 1e-9)
    }
    let turned = try #require(frontalLandmarks(noseShift: Point2D(x: 2.5, y: 0)).noseFaceCoordinates)
    #expect(turned.x - base.x > 0.06)
  }
}

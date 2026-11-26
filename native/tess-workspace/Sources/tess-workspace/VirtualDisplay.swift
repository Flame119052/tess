import CoreGraphics
import Foundation
import ObjectiveC

enum VirtualDisplayError: LocalizedError {
  case unsupported(String)
  case applyFailed

  var errorDescription: String? {
    switch self {
    case .unsupported(let detail): return detail
    case .applyFailed: return "macOS rejected the virtual display settings."
    }
  }
}

final class VirtualDisplay {
  private let display: NSObject
  let displayID: CGDirectDisplayID
  let width: Int
  let height: Int

  static var available: Bool {
    NSClassFromString("CGVirtualDisplay") != nil &&
      NSClassFromString("CGVirtualDisplayDescriptor") != nil &&
      NSClassFromString("CGVirtualDisplaySettings") != nil &&
      NSClassFromString("CGVirtualDisplayMode") != nil
  }

  init(name: String, width: Int, height: Int, serial: UInt32) throws {
    guard
      let descriptorClass = NSClassFromString("CGVirtualDisplayDescriptor") as? NSObject.Type,
      let displayClass = NSClassFromString("CGVirtualDisplay") as? NSObject.Type,
      let settingsClass = NSClassFromString("CGVirtualDisplaySettings") as? NSObject.Type,
      let modeClass = NSClassFromString("CGVirtualDisplayMode") as? NSObject.Type
    else {
      throw VirtualDisplayError.unsupported(
        "CGVirtualDisplay is unavailable in this macOS SDK/runtime."
      )
    }

    let descriptor = descriptorClass.init()
    descriptor.setValue(name, forKey: "name")
    descriptor.setValue(UInt32(width * 2), forKey: "maxPixelsWide")
    descriptor.setValue(UInt32(height * 2), forKey: "maxPixelsHigh")
    descriptor.setValue(UInt32(0x5445), forKey: "vendorID")
    descriptor.setValue(UInt32(0x5353), forKey: "productID")
    descriptor.setValue(serial, forKey: "serialNum")
    let millimeters = CGSize(width: Double(width) / 110.0 * 25.4, height: Double(height) / 110.0 * 25.4)
    descriptor.setValue(NSValue(size: millimeters), forKey: "sizeInMillimeters")

    guard
      let allocated = (displayClass as AnyObject).perform(NSSelectorFromString("alloc"))?
        .takeUnretainedValue() as? NSObject,
      let created = allocated.perform(NSSelectorFromString("initWithDescriptor:"), with: descriptor)?
        .takeRetainedValue() as? NSObject
    else {
      throw VirtualDisplayError.unsupported("macOS could not create the virtual display object.")
    }

    guard let mode = Self.makeMode(modeClass, width: UInt(width), height: UInt(height), refreshRate: 60) else {
      throw VirtualDisplayError.unsupported("macOS could not create the virtual display mode.")
    }
    let settings = settingsClass.init()
    settings.setValue(1, forKey: "hiDPI")
    settings.setValue([mode], forKey: "modes")
    guard Self.apply(created, settings: settings) else {
      throw VirtualDisplayError.applyFailed
    }
    guard let idNumber = created.value(forKey: "displayID") as? NSNumber else {
      throw VirtualDisplayError.unsupported("macOS did not return the virtual display id.")
    }
    self.display = created
    self.displayID = CGDirectDisplayID(idNumber.uint32Value)
    self.width = width
    self.height = height
  }

  private static func objcSend3(_ target: AnyObject, _ selector: Selector, _ a: UInt, _ b: UInt, _ c: Double) -> AnyObject? {
    typealias Send3 = @convention(c) (AnyObject, Selector, UInt, UInt, Double) -> Unmanaged<AnyObject>?
    guard let symbol = dlsym(dlopen(nil, RTLD_NOW), "objc_msgSend") else { return nil }
    let send = unsafeBitCast(symbol, to: Send3.self)
    return send(target, selector, a, b, c)?.takeRetainedValue()
  }

  private static func makeMode(_ modeClass: NSObject.Type, width: UInt, height: UInt, refreshRate: Double) -> AnyObject? {
    guard let allocated = (modeClass as AnyObject).perform(NSSelectorFromString("alloc"))?.takeUnretainedValue() else {
      return nil
    }
    return objcSend3(allocated, NSSelectorFromString("initWithWidth:height:refreshRate:"), width, height, refreshRate)
  }

  private static func apply(_ display: NSObject, settings: NSObject) -> Bool {
    typealias Apply = @convention(c) (AnyObject, Selector, AnyObject) -> Bool
    guard let symbol = dlsym(dlopen(nil, RTLD_NOW), "objc_msgSend") else { return false }
    let send = unsafeBitCast(symbol, to: Apply.self)
    return send(display, NSSelectorFromString("applySettings:"), settings)
  }
}

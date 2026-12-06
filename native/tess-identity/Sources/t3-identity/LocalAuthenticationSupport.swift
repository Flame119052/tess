import Foundation
import LocalAuthentication

enum LocalAuthenticationSupport {
  static func ownerAuthenticationAvailable() -> Bool {
    let context = LAContext()
    var error: NSError?
    return context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
      || context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error)
  }

  static func authenticateOwner(reason: String) async -> Bool {
    let context = LAContext()
    context.localizedCancelTitle = "Cancel"
    var error: NSError?
    let policy: LAPolicy = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
      ? .deviceOwnerAuthenticationWithBiometrics
      : .deviceOwnerAuthentication
    guard context.canEvaluatePolicy(policy, error: &error) else { return false }
    do {
      return try await context.evaluatePolicy(policy, localizedReason: reason)
    } catch {
      return false
    }
  }
}

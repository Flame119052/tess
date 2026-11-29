import Foundation
import Security

/// The owner profile lives only in this Mac's Keychain, readable while unlocked and never synced or backed up off-device.
struct IdentityStore {
  var service = "com.t3code.tess.identity"
  var account = "owner-face-embedding"

  private func baseQuery() -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
  }

  private func loadData() -> Data? {
    var query = baseQuery()
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess else { return nil }
    return item as? Data
  }

  func loadProfile() -> OwnerFaceProfile? {
    loadData().flatMap(OwnerFaceProfileCodec.decode)
  }

  private func saveData(_ data: Data) -> Bool {
    var attributes = baseQuery()
    attributes[kSecValueData as String] = data
    attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    let status = SecItemAdd(attributes as CFDictionary, nil)
    if status == errSecDuplicateItem {
      return SecItemUpdate(baseQuery() as CFDictionary, [kSecValueData as String: data] as CFDictionary) == errSecSuccess
    }
    return status == errSecSuccess
  }

  @discardableResult
  func saveProfile(_ profile: OwnerFaceProfile) -> Bool {
    guard let data = OwnerFaceProfileCodec.encode(profile) else { return false }
    return saveData(data)
  }

  @discardableResult
  func reset() -> Bool {
    let status = SecItemDelete(baseQuery() as CFDictionary)
    return status == errSecSuccess || status == errSecItemNotFound
  }

  var isEnrolled: Bool { loadProfile() != nil }
}

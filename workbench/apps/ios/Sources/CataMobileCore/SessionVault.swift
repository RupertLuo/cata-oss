import Foundation
import Security

public protocol SessionVault: Sendable {
    func load() throws -> Session?
    func save(_ session: Session) throws
    func clear() throws
}

public struct KeychainSessionVault: SessionVault {
    private let service: String
    public init(serviceOrigin: String) { service = "app.cata.mobile.session:\(serviceOrigin)" }
    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: "product-session"]
    }
    public func load() throws -> Session? {
        var query = query
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = value as? Data else { throw VaultError(status: status) }
        return try Wire.decoder().decode(Session.self, from: data)
    }
    public func save(_ session: Session) throws {
        let data = try Wire.encoder().encode(session)
        let update = [kSecValueData as String: data] as CFDictionary
        let status = SecItemUpdate(query as CFDictionary, update)
        if status == errSecItemNotFound {
            var insert = query
            insert[kSecValueData as String] = data
            insert[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            let added = SecItemAdd(insert as CFDictionary, nil)
            guard added == errSecSuccess else { throw VaultError(status: added) }
        } else if status != errSecSuccess { throw VaultError(status: status) }
    }
    public func clear() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw VaultError(status: status) }
    }
    private struct VaultError: LocalizedError {
        let status: OSStatus
        var errorDescription: String? { "无法安全保存登录状态，请重新尝试。" }
    }
}

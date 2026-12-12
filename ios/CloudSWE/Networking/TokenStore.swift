import Foundation
import Security
import Synchronization

/// Where the sign-in token is kept. The token is never logged or printed.
nonisolated protocol TokenStore: Sendable {
    func token() -> String?
    func save(_ token: String) throws
    func delete()
}

/// The token in the Keychain: a generic password under the app's bundle ID, readable after the first unlock so a
/// stream can reconnect while the phone is locked.
nonisolated struct KeychainTokenStore: TokenStore {
    /// The Keychain refused a write.
    struct Failure: Error, Hashable {
        let status: OSStatus
    }

    let service: String
    let account: String

    init(service: String = Bundle.main.bundleIdentifier ?? "com.anmolhurkat.CloudSWE", account: String = "session-token") {
        self.service = service
        self.account = account
    }

    private var query: [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account]
    }

    func token() -> String? {
        var search = query
        search[kSecReturnData] = true
        search[kSecMatchLimit] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(search as CFDictionary, &result) == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    func save(_ token: String) throws {
        let data = Data(token.utf8)
        let update: [CFString: Any] = [kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlock]
        let updated = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if updated == errSecSuccess { return }
        guard updated == errSecItemNotFound else { throw Failure(status: updated) }
        let added = SecItemAdd(query.merging(update) { $1 } as CFDictionary, nil)
        guard added == errSecSuccess else { throw Failure(status: added) }
    }

    func delete() {
        SecItemDelete(query as CFDictionary)
    }
}

/// A token held in memory, for tests and previews.
nonisolated final class InMemoryTokenStore: TokenStore {
    private let stored: Mutex<String?>

    init(token: String? = nil) { stored = Mutex(token) }

    func token() -> String? { stored.withLock { $0 } }
    func save(_ token: String) { stored.withLock { $0 = token } }
    func delete() { stored.withLock { $0 = nil } }
}

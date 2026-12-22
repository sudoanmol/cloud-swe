import Foundation
import Security
import Synchronization

/// Where the sign-in token is kept. The token is never logged or printed.
nonisolated protocol TokenStore: Sendable {
    func token() -> String?
    func save(_ token: String) throws
    func delete()
}

/// The token in the Keychain: a generic password under the app's bundle ID, kept on this phone only, readable after the
/// first unlock so a stream can reconnect while the phone is locked. It is read from the Keychain once, when the store
/// is made, and held in memory after that, since every request asks for it: each Keychain read is a round trip to
/// another process. Every change goes through this store, so the copy held stays the stored one.
nonisolated final class KeychainTokenStore: TokenStore {
    /// The Keychain refused a write.
    struct Failure: Error, Hashable {
        let status: OSStatus
    }

    let service: String
    let account: String
    private let held: Mutex<String?>

    init(service: String = Bundle.main.bundleIdentifier ?? "com.anmolhurkat.CloudSWE", account: String = "session-token") {
        self.service = service
        self.account = account
        held = Mutex(Self.read(service: service, account: account))
    }

    private static func query(service: String, account: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account]
    }

    private var query: [CFString: Any] { Self.query(service: service, account: account) }

    private static func read(service: String, account: String) -> String? {
        var search = query(service: service, account: account)
        search[kSecReturnData] = true
        search[kSecMatchLimit] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(search as CFDictionary, &result) == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    func token() -> String? { held.withLock { $0 } }

    func save(_ token: String) throws {
        let data = Data(token.utf8)
        let update: [CFString: Any] = [kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        let updated = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if updated != errSecSuccess {
            guard updated == errSecItemNotFound else { throw Failure(status: updated) }
            let added = SecItemAdd(query.merging(update) { $1 } as CFDictionary, nil)
            guard added == errSecSuccess else { throw Failure(status: added) }
        }
        held.withLock { $0 = token }
    }

    func delete() {
        SecItemDelete(query as CFDictionary)
        held.withLock { $0 = nil }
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

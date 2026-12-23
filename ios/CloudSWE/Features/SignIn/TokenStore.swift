import Foundation
import Security
import Synchronization

/// Where the sign-in token is kept. The token is never logged or printed.
nonisolated protocol TokenStore: Sendable {
    func token() -> String?
    /// Throws `SignInError.notSaved` when it can't be kept.
    func save(_ token: String) throws
    func delete()
}

/// The token in the Keychain: a generic password under the app's bundle ID, kept on this phone only, readable after the
/// first unlock so a stream can reconnect while the phone is locked. It is read from the Keychain once, when the store
/// is made, and held in memory after that, since every request asks for it: each Keychain read is a round trip to
/// another process. Every change goes through this store, so the copy held stays the stored one.
nonisolated final class KeychainTokenStore: TokenStore {
    let service: String
    private let held = Mutex<String?>(nil)

    init(service: String = Bundle.main.bundleIdentifier ?? "com.anmolhurkat.CloudSWE") {
        self.service = service
        var found: CFTypeRef?
        let search = query.merging([kSecReturnData: true]) { $1 }
        if SecItemCopyMatching(search as CFDictionary, &found) == errSecSuccess, let data = found as? Data {
            held.withLock { $0 = String(data: data, encoding: .utf8) }
        }
    }

    private var query: [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: "session-token"]
    }

    func token() -> String? { held.withLock { $0 } }

    func save(_ token: String) throws {
        delete()
        let item = query.merging([
            kSecValueData: Data(token.utf8), kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]) { $1 }
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw SignInError.notSaved }
        held.withLock { $0 = token }
    }

    func delete() {
        SecItemDelete(query as CFDictionary)
        held.withLock { $0 = nil }
    }
}

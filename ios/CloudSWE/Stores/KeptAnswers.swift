import Foundation

/// The server's last answers to what the first screens read, kept on the phone so they open with them instead of
/// placeholders: the Chats list's first page, the account and its picture, whether a model key is saved, and the
/// environments' names. A store shows its kept answer at once, asks the server as before, and changes what it shows
/// and keeps only when the answer differs.
///
/// No secret is kept: not the model key, and not a variable's value, so an environment's own screen waits for the
/// server. A chat's row holds what the list shows of it: its title, the start of its newest message, its repository,
/// its run state and its times. The files can be read only while the phone is unlocked, sit in the caches folder,
/// which no backup takes, and are removed when the person signs out or the server refuses the sign-in.
nonisolated struct KeptAnswers: Sendable {
    enum Name: String {
        /// The Chats list's first page, as `[SessionSummary]`.
        case chats
        case account
        case picture
        case modelKey = "model-key"
        /// The names only, as `[String]`.
        case environments
    }

    /// Nil keeps nothing: sample data, the gallery and tests.
    let directory: URL?

    static let none = KeptAnswers(directory: nil)

    static var onPhone: KeptAnswers {
        KeptAnswers(directory: URL.cachesDirectory.appending(path: "KeptAnswers", directoryHint: .isDirectory))
    }

    /// The answer kept under `name`. Nil when none is, or when it no longer reads as `Value`.
    func read<Value: Decodable>(_ name: Name, as type: Value.Type = Value.self) -> Value? {
        guard let file = file(name), let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder.cloudSWE.decode(Value.self, from: data)
    }

    /// A write that fails only leaves the next launch without this answer.
    func write(_ value: some Encodable, as name: Name) {
        guard let directory, let file = file(name), let data = try? JSONEncoder.cloudSWE.encode(value) else { return }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try? data.write(to: file, options: [.atomic, .completeFileProtection])
    }

    func forget() {
        guard let directory else { return }
        try? FileManager.default.removeItem(at: directory)
    }

    private func file(_ name: Name) -> URL? {
        directory?.appending(path: "\(name.rawValue).json")
    }
}

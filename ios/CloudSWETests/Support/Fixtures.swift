import Foundation

@testable import CloudSWE

/// Reads the server's JSON samples straight from `protocol/fixtures` in the checkout. Tests run on the Simulator,
/// which shares the Mac's files, so nothing is copied into a bundle and a new fixture needs no project change.
nonisolated enum Fixtures {
    static let repository = URL(filePath: #filePath)
        .deletingLastPathComponent()  // Support
        .deletingLastPathComponent()  // CloudSWETests
        .deletingLastPathComponent()  // ios
        .deletingLastPathComponent()
    static let directory = repository.appending(path: "protocol/fixtures")

    /// Every fixture file name, such as `Session.json` and `RunState.failed.json`, sorted.
    static var names: [String] {
        get throws {
            try FileManager.default.contentsOfDirectory(atPath: directory.path).filter { $0.hasSuffix(".json") }.sorted()
        }
    }

    static func data(_ name: String) throws -> Data {
        try Data(contentsOf: directory.appending(path: name))
    }
}

/// A fixture decoded as the type the caller needs.
nonisolated func fixture<T: Decodable>(_ name: String, as type: T.Type = T.self) throws -> T {
    try JSONDecoder.cloudSWE.decode(type, from: Fixtures.data(name))
}

import Foundation
import Testing

@testable import CloudSWE

struct CodeLanguageTests {
    @Test(arguments: [
        ("server/src/git/proxy.ts", "typescript"),
        ("App.TSX", "tsx"),
        ("deploy/Dockerfile.worker", "dockerfile"),
        ("Makefile", "make"),
        (".env", "ini"),
    ])
    func picksTheLanguageFromTheName(path: String, id: String) {
        #expect(CodeLanguage.forPath(path)?.id == id)
    }

    @Test(arguments: ["LICENSE", "notes.unknown", "archive.tar.zst", "dir.with.dots/LICENSE", ".hidden", ""])
    func leavesOtherFilesAsPlainText(path: String) {
        #expect(CodeLanguage.forPath(path) == nil)
    }

    /// The web bundle writes the grammars it ships to `languages.json`; a language it lacks would fail to load.
    @Test func picksOnlyBundledGrammars() throws {
        let bundled = try JSONDecoder().decode(Set<String>.self, from: Data(contentsOf: CodeViewerFiles.bundle.appending(path: "languages.json")))
        let missing = Set(CodeLanguage.all.map(\.id)).subtracting(bundled)
        #expect(missing.isEmpty, "Not in the web bundle: \(missing.sorted())")
    }
}

/// The checkout's copy of the web bundle, read straight from the Mac's files as `Fixtures` does.
nonisolated enum CodeViewerFiles {
    static let bundle: URL = URL(filePath: #filePath)
        .deletingLastPathComponent()  // CodeViewer
        .deletingLastPathComponent()  // CloudSWETests
        .deletingLastPathComponent()  // ios
        .appending(path: "CloudSWE/CodeViewer/CodeViewer.bundle")
}

import Foundation
import Testing

@testable import CloudSWE

struct CodeLanguageTests {
    @Test(arguments: [
        ("server/src/git/proxy.ts", "typescript"),
        ("App.TSX", "tsx"),
        ("scripts/test.mjs", "javascript"),
        ("ios/CloudSWE/App/RootView.swift", "swift"),
        ("Dockerfile", "dockerfile"),
        ("deploy/Dockerfile.worker", "dockerfile"),
        ("Makefile", "make"),
        ("protocol/fixtures/Changes.json", "json"),
        ("README.md", "markdown"),
        ("main.tf", "terraform"),
        ("include/vector.hpp", "cpp"),
        ("lib/a.h", "c"),
        (".env", "ini"),
    ])
    func picksTheLanguageFromTheName(path: String, id: String) {
        #expect(CodeLanguage.forPath(path)?.id == id)
    }

    @Test(arguments: ["LICENSE", "notes.unknown", "archive.tar.zst", "dir.with.dots/LICENSE", ".hidden", ""])
    func leavesOtherFilesAsPlainText(path: String) {
        #expect(CodeLanguage.forPath(path) == nil)
    }

    @Test func namesTheLanguage() {
        #expect(CodeLanguage.forPath("a/b.ts")?.name == "TypeScript")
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

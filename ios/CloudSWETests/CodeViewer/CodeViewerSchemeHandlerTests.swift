import Foundation
import Testing

@testable import CloudSWE

struct CodeViewerSchemeHandlerTests {
    private func file(_ url: String) -> URL? {
        CodeViewerSchemeHandler.file(for: URL(string: url)!)
    }

    @Test func servesThePageFromTheAppBundle() throws {
        let page = try #require(file(CodeViewerSchemeHandler.page.absoluteString))
        #expect(FileManager.default.fileExists(atPath: page.path))
        #expect(page.path.contains("CodeViewer.bundle"))
    }

    @Test(arguments: [
        "cloudswe-code://app/../Info.plist",
        "cloudswe-code://app/chunks/../../Info.plist",
        "cloudswe-code://other/index.html",
        "https://app/index.html",
        "cloudswe-code://app/",
        "cloudswe-code://app/fonts/Secret.ttf",
        "cloudswe-code://app/fonts/JetBrainsMono-Regular.otf",
    ])
    func refusesAnythingElse(url: String) {
        #expect(file(url) == nil)
    }

    @Test func namesTheTypes() {
        #expect(CodeViewerSchemeHandler.mimeType(for: "js").hasPrefix("text/javascript"))
        #expect(CodeViewerSchemeHandler.mimeType(for: "css").hasPrefix("text/css"))
        #expect(CodeViewerSchemeHandler.mimeType(for: "ttf") == "font/ttf")
    }
}

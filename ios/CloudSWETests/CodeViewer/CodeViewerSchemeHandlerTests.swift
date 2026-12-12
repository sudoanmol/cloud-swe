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
        "cloudswe-code://app/fonts/JetBrainsMono-Regular.ttf",
        "cloudswe-code://app/fonts/OpenMono-Regular.otf",
        "cloudswe-code://app/fonts/Allo-Regular.ttf",
        "cloudswe-code://app/fonts/OpenMono-Bold.ttf",
    ])
    func refusesAnythingElse(url: String) {
        #expect(file(url) == nil)
    }

    /// The page's `@font-face` rules load these (`ios/web/src/style.css`).
    @Test(arguments: [
        "OpenMono-Regular.ttf", "OpenMono-Medium.ttf", "OpenMono-SemiBold.ttf", "Allo-Regular.otf", "Allo-Medium.otf",
    ])
    func servesTheBundledFonts(name: String) throws {
        let font = try #require(file("cloudswe-code://app/fonts/\(name)"))
        #expect(font.lastPathComponent == name)
        #expect(FileManager.default.fileExists(atPath: font.path))
    }

    @Test func namesTheTypes() {
        #expect(CodeViewerSchemeHandler.mimeType(for: "js").hasPrefix("text/javascript"))
        #expect(CodeViewerSchemeHandler.mimeType(for: "css").hasPrefix("text/css"))
        #expect(CodeViewerSchemeHandler.mimeType(for: "ttf") == "font/ttf")
        #expect(CodeViewerSchemeHandler.mimeType(for: "otf") == "font/otf")
    }
}

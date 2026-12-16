import Foundation
import Testing

@testable import CloudSWE

struct CodeViewerPayloadTests {
    private func object(_ json: String) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
    }

    @Test func writesEveryMissingValueAsNull() async throws {
        let binary = CodeDiffFile(path: "assets/logo.png", oldPath: nil, status: "added", added: nil, removed: nil, binary: true, patch: nil, patchTruncated: false)
        let payload = try object(await CodeViewerPayload.diff([binary], footer: nil, strings: .standard))
        let file = try #require((payload["files"] as? [[String: Any]])?.first)
        for key in ["oldPath", "added", "removed", "patch", "language"] {
            #expect(file[key] is NSNull, "\(key) should be null")
        }
        #expect(payload["footer"] is NSNull)
    }

    @Test func carriesTheServerFieldsAndTheLanguage() async throws {
        let renamed = CodeDiffFile(
            path: "src/session.ts", oldPath: "src/auth.ts", status: "renamed", added: 2, removed: 1, binary: false,
            patch: "diff --git a/src/auth.ts b/src/session.ts\n", patchTruncated: true)
        let payload = try object(await CodeViewerPayload.diff([renamed], footer: "Showing the first 1,000 changed files.", strings: .standard))
        let file = try #require((payload["files"] as? [[String: Any]])?.first)
        #expect(file["path"] as? String == "src/session.ts")
        #expect(file["oldPath"] as? String == "src/auth.ts")
        #expect(file["added"] as? Int == 2)
        #expect(file["removed"] as? Int == 1)
        #expect(file["patchTruncated"] as? Bool == true)
        #expect(file["language"] as? String == "typescript")
        #expect(payload["footer"] as? String == "Showing the first 1,000 changed files.")
        #expect(payload["notShown"] as? String == CodeViewerPayload.Strings.standard.notShown)
    }

    /// Text that looks like markup or script stays a JSON string: the page never parses it as HTML.
    @Test func keepsTextAsData() async throws {
        let text = "</script><script>alert(1)</script>\n\"quoted\" \\ back\u{2028}line"
        let payload = try object(await CodeViewerPayload.file(path: "a.html", text: text, highlight: nil))
        #expect(payload["text"] as? String == text)
        #expect(payload["highlight"] is NSNull)
        #expect(payload["language"] as? String == "html")
    }

    @Test func writesTheHighlightedRange() async throws {
        let payload = try object(await CodeViewerPayload.file(path: "a.ts", text: "", highlight: 42...46))
        let range = try #require(payload["highlight"] as? [String: Int])
        #expect(range == ["start": 42, "end": 46])
    }

    @Test func readsThePageEvents() {
        #expect(CodeViewerEvent(message: ["type": "loaded"]) == .loaded)
        #expect(CodeViewerEvent(message: ["type": "rendered", "seq": 3]) == .rendered(seq: 3))
        #expect(CodeViewerEvent(message: ["type": "rendered"]) == nil)
        #expect(CodeViewerEvent(message: ["type": "mark", "name": "setup", "at": 120]) == .mark("setup", at: 120))
        #expect(CodeViewerEvent(message: ["type": "toggle", "path": "a.ts"]) == .toggle(path: "a.ts"))
        #expect(CodeViewerEvent(message: ["type": "error", "message": "boom"]) == .error("boom"))
        #expect(CodeViewerEvent(message: ["type": "toggle"]) == nil)
        #expect(CodeViewerEvent(message: ["type": "unknown"]) == nil)
        #expect(CodeViewerEvent(message: "loaded") == nil)
    }
}

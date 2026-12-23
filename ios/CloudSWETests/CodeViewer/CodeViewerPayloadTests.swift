import Foundation
import Testing

@testable import CloudSWE

struct CodeViewerPayloadTests {
    private func object(_ json: String) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
    }

    @Test func leavesOutEveryMissingValue() async throws {
        let binary = CodeDiffFile(path: "assets/logo.png", added: nil, removed: nil, binary: true, patch: nil)
        let payload = try object(await CodeViewerPayload.diff([binary]))
        let file = try #require((payload["files"] as? [[String: Any]])?.first)
        #expect(Set(file.keys) == ["path", "binary", "patchTruncated"])
        #expect(Set(payload.keys) == ["files"])
    }

    @Test func carriesTheServerFields() async throws {
        let cut = CodeDiffFile(
            path: "src/session.ts", added: 2, removed: 1, patch: "diff --git a/src/auth.ts b/src/session.ts\n",
            patchTruncated: true)
        let payload = try object(
            await CodeViewerPayload.diff([cut], footer: "Showing the first 1,000 changed files."))
        let file = try #require((payload["files"] as? [[String: Any]])?.first)
        #expect(file["path"] as? String == "src/session.ts")
        #expect(file["added"] as? Int == 2)
        #expect(file["removed"] as? Int == 1)
        #expect(file["binary"] as? Bool == false)
        #expect(file["patch"] as? String == "diff --git a/src/auth.ts b/src/session.ts\n")
        #expect(file["patchTruncated"] as? Bool == true)
        #expect(payload["footer"] as? String == "Showing the first 1,000 changed files.")
    }

    /// Text that looks like markup or script stays a JSON string: the page never parses it as HTML.
    @Test func keepsTextAsData() async throws {
        let text = "</script><script>alert(1)</script>\n\"quoted\" \\ back\u{2028}line"
        let payload = try object(await CodeViewerPayload.file(path: "a.html", text: text))
        #expect(payload["text"] as? String == text)
        #expect(payload["path"] as? String == "a.html")
        #expect(payload["highlight"] == nil)
    }

    @Test func writesTheHighlightedRange() async throws {
        let payload = try object(await CodeViewerPayload.file(path: "a.ts", text: "", highlight: 42...46))
        #expect(payload["highlight"] as? [Int] == [42, 46])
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

    /// A dictionary's order changes from one encoder to the next, so an unsorted payload would be sent again.
    @Test func theSameContentEncodesToTheSameText() async throws {
        let payload = try await CodeViewerPayload.file(path: "a.ts", text: "let a = 1", highlight: 1...2)
        let keys = ["\"highlight\"", "\"path\"", "\"text\""]
        let places = try keys.map { try #require(payload.range(of: $0)).lowerBound }
        #expect(places == places.sorted())
        #expect(try await CodeViewerPayload.file(path: "a.ts", text: "let a = 1", highlight: 1...2) == payload)
    }
}

import Foundation
import Testing

@testable import CloudSWE

/// A newer server may add an enum value or a union variant. The app keeps it, with its raw value, and encodes it back
/// unchanged.
struct ToleranceTests {
    private let session = "0b9a5c1e-7d2f-4e8a-9b3c-5d6e7f8a9b0c"
    private let run = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6a7b"
    private let at = "2026-11-16T09:30:00.000Z"

    /// Decodes `text`, checks the result, and checks it encodes back to the same JSON.
    private func roundTrip<T: Codable>(_ type: T.Type, _ text: String, _ check: (T) -> Bool) throws {
        let value = try decode(type, text)
        #expect(check(value), "\(value)")
        #expect(try encodedJSON(value) == json(text))
    }

    private func isUnknown(_ variant: UnknownVariant, _ tag: String) -> Bool { variant.tag == tag }

    @Test func runState() throws {
        try roundTrip(RunState.self, #"{ "kind": "paused", "runId": "\#(run)", "until": "\#(at)" }"#) {
            if case .unknown(let variant) = $0 { isUnknown(variant, "paused") } else { false }
        }
        try roundTrip(RunState.self, #"{ "kind": "failed", "runId": "\#(run)", "code": "quota", "message": "Out" }"#) {
            if case .failed(let failure) = $0 { failure.code == .unknown("quota") } else { false }
        }
    }

    @Test func entry() throws {
        try roundTrip(Entry.self, #"{ "id": "9", "createdAt": "\#(at)", "kind": "divider", "label": "Today" }"#) {
            if case .unknown(let variant) = $0.body { isUnknown(variant, "divider") && $0.id == EntryID("9") } else { false }
        }
        let message = #"""
            { "id": "4", "createdAt": "\#(at)", "kind": "message", "role": "system", "status": "draft",
              "content": [{ "kind": "text", "text": "Hi" }] }
            """#
        try roundTrip(Entry.self, message) {
            if case .message(let body) = $0.body {
                body.role == .unknown("system") && body.status == .unknown("draft")
            } else { false }
        }
    }

    @Test func contentBlock() throws {
        try roundTrip(ContentBlock.self, #"{ "kind": "audio", "attachmentId": "x" }"#) {
            if case .unknown(let variant) = $0 { isUnknown(variant, "audio") } else { false }
        }
        try roundTrip(ContentBlock.self, #"{ "kind": "image", "attachmentId": "\#(run)", "mediaType": "image/heic" }"#) {
            if case .image(let image) = $0 { image.mediaType == .unknown("image/heic") } else { false }
        }
    }

    @Test func toolOutcome() throws {
        try roundTrip(ToolOutcome.self, #"{ "kind": "skipped", "reason": "Not needed" }"#) {
            if case .unknown(let variant) = $0 { isUnknown(variant, "skipped") } else { false }
        }
    }

    @Test func fileContent() throws {
        try roundTrip(FileContent.self, #"{ "kind": "image", "path": "a.png", "size": 3, "width": 1 }"#) {
            if case .unknown(let variant) = $0.kind { isUnknown(variant, "image") } else { false }
        }
    }

    @Test func device() throws {
        try roundTrip(Device.self, #"{ "state": "starting", "etaSeconds": 8 }"#) {
            if case .unknown(let variant) = $0 { isUnknown(variant, "starting") } else { false }
        }
        // A way to play the stream this app doesn't have keeps the device live, with a stream it can't play.
        let text = #"{ "state": "live", "model": null, "stream": { "protocol": "hls", "url": "https://a.test/x.m3u8" } }"#
        try roundTrip(Device.self, text) {
            guard case .live(let live) = $0, case .unknown(let variant) = live.stream else { return false }
            return isUnknown(variant, "hls")
        }
    }

    @Test func sessionEvent() throws {
        try roundTrip(SessionEvent.self, #"{ "kind": "typing", "who": "agent" }"#) {
            if case .unknown(let variant) = $0 { isUnknown(variant, "typing") } else { false }
        }
    }

    @Test func question() throws {
        let text = #"""
            { "id": "7c8d9e0f-1a2b-4c3d-8e5f-6a7b8c9d0e1f", "createdAt": "\#(at)", "state": "expired",
              "expiredAt": "\#(at)",
              "questions": [{ "question": "Which?", "header": "Pick", "multiSelect": false,
                              "options": [{ "label": "A", "description": "a" }, { "label": "B", "description": "b" }] }] }
            """#
        try roundTrip(Question.self, text) {
            if case .unknown(let variant) = $0.state { isUnknown(variant, "expired") && $0.questions.count == 1 } else { false }
        }
    }

    @Test func backgroundCommand() throws {
        let common = #""id": "\#(run)", "command": "pnpm dev", "cwd": "/w", "conversationId": "1", "startedAt": "\#(at)", "checkedAt": null"#
        try roundTrip(BackgroundCommand.self, "{ \(common), \"state\": \"suspended\" }") {
            if case .unknown(let variant) = $0.state { isUnknown(variant, "suspended") } else { false }
        }
        let exited = #"{ \#(common), "state": "exited", "exitCode": 1, "termination": "oom", "stoppedBy": null, "endedAt": "\#(at)" }"#
        let value = try decode(BackgroundCommand.self, exited)
        guard case .exited(let payload) = value.state else {
            Issue.record("\(value)")
            return
        }
        #expect(payload.termination == .unknown("oom"))
    }

    @Test func modelCredentialStatus() throws {
        try roundTrip(ModelCredentialStatus.self, #"{ "provider": "anthropic", "source": "oauth", "configured": true }"#) {
            $0.source == .unknown("oauth") && $0.configured
        }
    }

    @Test func apiErrorCode() throws {
        try roundTrip(ApiError.self, #"{ "error": { "code": "tea_time", "message": "Later." } }"#) {
            $0.error.code == .unknown("tea_time") && $0.error.code.rawValue == "tea_time"
        }
        let known = try decode(ApiError.self, #"{ "error": { "code": "sandbox_limit_reached", "message": "Wait." } }"#)
        #expect(known.error.code == .known(.sandboxLimitReached))
        let unavailable = try decode(ApiError.self, #"{ "error": { "code": "github_unavailable", "message": "Down." } }"#)
        #expect(unavailable.error.code == .known(.githubUnavailable))
        let missing = try decode(ApiError.self, #"{ "error": { "code": "github_identity_missing", "message": "Sign in." } }"#)
        #expect(missing.error.code == .known(.githubIdentityMissing))
    }

    @Test func otherUnions() throws {
        try roundTrip(SessionMatch.self, #"{ "field": "message", "snippet": "…the token…" }"#) {
            if case .unknown(let variant) = $0 { isUnknown(variant, "message") } else { false }
        }
        try roundTrip(UpdatedBy.self, #"{ "kind": "automation", "name": "nightly" }"#) {
            if case .unknown(let variant) = $0 { isUnknown(variant, "automation") } else { false }
        }
        try roundTrip(Workspace.self, #"{ "id": "\#(run)", "state": "hibernating" }"#) {
            $0.state == .unknown("hibernating")
        }
    }

    @Test func openNormalizesKnownRawValues() {
        #expect(Open<Workspace.State>(rawValue: "running") == .known(.running))
        #expect(Open<Workspace.State>(rawValue: "running").known == .running)
        #expect(Open<Workspace.State>(rawValue: "asleep").known == nil)
        #expect(Open<ApiErrorCode>(.sessionBusy).rawValue == "session_busy")
    }

    @Test func randomIdentifiersAreDistinctLowercaseV4UUIDs() {
        let first = OperationID.random().rawValue
        let second = OperationID.random().rawValue
        #expect(first != second)
        let uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
        #expect(first.wholeMatch(of: uuidPattern) != nil)
        #expect(second.wholeMatch(of: uuidPattern) != nil)
    }
}

struct TimestampTests {
    @Test(arguments: [
        "2026-11-16T09:30:00.000Z", "2026-11-16T09:30:00Z", "2026-11-16T09:30:00.5Z", "2026-11-16T09:30:00.123456Z",
    ])
    func readsWithAndWithoutFractions(_ text: String) throws {
        let date = try #require(Timestamp.date(from: text))
        let whole = try #require(Timestamp.date(from: "2026-11-16T09:30:00Z"))
        #expect(date.timeIntervalSince(whole) >= 0 && date.timeIntervalSince(whole) < 1)
    }

    @Test func writesMilliseconds() throws {
        let date = try #require(Timestamp.date(from: "2026-11-16T09:30:00.250Z"))
        #expect(Timestamp.string(from: date) == "2026-11-16T09:30:00.250Z")
        #expect(try encodedJSON([date]) == json(#"["2026-11-16T09:30:00.250Z"]"#))
    }

    @Test func refusesOtherText() {
        #expect(Timestamp.date(from: "16 Nov 2026") == nil)
        #expect(throws: DecodingError.self) { try decode([Date].self, #"["yesterday"]"#) }
    }
}

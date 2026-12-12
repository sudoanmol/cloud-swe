import Foundation
import Testing

@testable import CloudSWE

private let calendar = {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .current
    return calendar
}()

private func content(
    _ session: SessionSummary, _ match: SessionMatch, words: [String] = ["retry"]
) -> SearchRowContent {
    SearchRowContent(
        .init(session: session, match: match), words: words, now: Sample.now, calendar: calendar,
        locale: Locale(identifier: "en_US"))
}

struct SearchTextTests {
    @Test func theQueryIsCutToWhatTheServerAccepts() {
        #expect(SearchText.query("  webhook \n retry ") == "webhook retry")
        #expect(SearchText.query("   ") == "")
        let words = (1...12).map(String.init).joined(separator: " ")
        #expect(SearchText.words(SearchText.query(words)).count == SearchLimits.terms)
        #expect(SearchText.query(String(repeating: "x", count: 500)).count == SearchLimits.query)
    }

    @Test func everyPlaceAWordStandsIsFoundWhateverItsCase() {
        let text = "Retry the retry"
        #expect(SearchText.matches(of: ["retry"], in: text).map { String(text[$0]) } == ["Retry", "retry"])
        #expect(SearchText.matches(of: ["queue"], in: text).isEmpty)
    }

    @Test func aRowSaysWhereTheChatStandsOrWhatMatched() {
        let running = Sample.summary(run: .running("run-1"), updatedAt: Sample.ago(minutes: 1))
        #expect(content(running, .title).detail == "Running · 1m")
        #expect(content(running, .title).isRunning)

        let done = Sample.summary(updatedAt: Sample.ago(days: 18))
        #expect(content(done, .title).detail == "Done · Oct 31")
        #expect(content(done, .title).statusTone == nil)

        let snippet = "…the renewal now waits for one retry before it gives up…"
        #expect(content(done, .preview(snippet: snippet)).detail == snippet)

        let archived = Sample.summary(repo: "sudoanmol/retry-lab", archivedAt: Sample.ago(days: 20))
        #expect(content(archived, .repo).detail == "Archived · in retry-lab")
        #expect(content(archived, .preview(snippet: snippet)).detail == "Archived · \(snippet)")
    }

    @Test func theOwnerShowsWhenItIsWhatMatched() {
        let chat = Sample.summary(repo: "sudoanmol/retry-lab")
        #expect(content(chat, .repo, words: ["sudoanmol"]).detail == "Done · in sudoanmol/retry-lab")
    }
}

@Suite(.timeLimit(.minutes(1)))
struct SearchModelTests {
    private let service = SampleService(.search)
    private let pause = SampleGate()

    private func makeModel(_ text: String) -> (SearchModel, SessionListStore) {
        let store = SessionListStore(service: service, now: { Sample.now })
        let pause = pause
        return (SearchModel(store: store, text: text, sleep: { _ in try await pause.pass() }), store)
    }

    @Test func nothingIsAskedUntilTypingPauses() async {
        let (model, store) = makeModel("retry")
        let run = Task { await model.queryChanged() }
        await pause.arrived()
        #expect(service.calls(to: .searchSessions).isEmpty)
        pause.release()
        await run.value
        #expect(service.calls(to: .searchSessions).count == 1)
        #expect(store.searchResults?.results.rows.count == 4)
    }

    @Test func aQueryTypedOverBeforeThePauseEndsIsNeverSent() async {
        let (model, _) = makeModel("ret")
        let run = Task { await model.queryChanged() }
        await pause.arrived()
        run.cancel()
        await run.value
        #expect(service.calls(to: .searchSessions).isEmpty)
    }

    @Test func comingBackToAnAnsweredQueryAsksNothing() async {
        let (model, _) = makeModel("retry")
        pause.release()
        await model.queryChanged()
        await model.queryChanged()
        #expect(service.calls(to: .searchSessions).count == 1)
    }

    @Test func clearingTheFieldClearsTheResultsAtOnce() async {
        let (model, store) = makeModel("retry")
        pause.release()
        await model.queryChanged()
        model.text = "  "
        await model.queryChanged()
        #expect(store.searchResults == nil)
    }

    @Test func thePhaseFollowsTheAnswer() async {
        let (model, store) = makeModel("webhook retry nothing")
        func phase() -> SearchPhase {
            .of(query: model.query, held: store.searchResults, isSearching: store.isSearching)
        }
        guard case .searching = phase() else { return #expect(Bool(false), "nothing answered yet") }
        pause.release()
        await model.queryChanged()
        guard case .noResults("webhook retry nothing") = phase() else { return #expect(Bool(false), "no matches") }
        service.onNext(.searchSessions, .fail(.noAnswer))
        model.text = "retry"
        await model.queryChanged()
        guard case .failed(_, .noAnswer) = phase() else { return #expect(Bool(false), "a failed search") }
        model.text = ""
        guard case .prompt = phase() else { return #expect(Bool(false), "an empty field") }
    }
}

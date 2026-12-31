import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct ModelCatalogueTests {
    private let folder = TemporaryFolder()

    /// An account with a key for each of these.
    private func account(_ providers: ModelProvider...) -> SampleService {
        var state = SampleState()
        state.modelKeys = Dictionary(uniqueKeysWithValues: providers.map { ($0, .client) })
        return SampleService(state)
    }

    @Test func groupsAndNamesWhatTheServerLists() async {
        let catalogue = ModelCatalogue(service: account(.anthropic, .google, .openai))
        #expect(catalogue.name(of: Sample.opus()) == "claude-opus-5-6")
        await catalogue.answer.refresh()
        #expect(catalogue.groups.map(\.provider) == [.anthropic, .google, .openai])
        #expect(catalogue.groups.map(\.models.count) == [4, 3, 2])
        #expect(catalogue.name(of: Sample.opus()) == "Opus 5.6")
        #expect(catalogue.name(of: Sample.carbon()) == "Gemini 4 Carbon")
        // A chat can still run on a model the server has dropped, or on a provider this app doesn't know.
        #expect(catalogue.name(ofModel: "large", from: "mistral") == "large")
    }

    @Test func aProviderTheAppDoesNotKnowIsLeftOutOfThePicker() throws {
        let model = #"{ "id": "large", "name": "Large", "efforts": ["high", "extreme"] }"#
        let list = #"{ "providers": [{ "provider": "mistral", "configured": true, "models": [\#(model)] }] }"#
        folder.kept.write(try JSONDecoder.cloudSWE.decode(ListModelsResponse.self, from: Data(list.utf8)), as: .models)
        let catalogue = ModelCatalogue(service: SampleService(SampleState()), kept: folder.kept)
        #expect(catalogue.groups.isEmpty)
        #expect(catalogue.name(ofModel: "large", from: "mistral") == "Large")
    }

    @Test func aChoiceStaysWithItsProviderWhenTheKeyIsGone() async {
        let catalogue = ModelCatalogue(service: account(.anthropic))
        await catalogue.answer.refresh()
        #expect(catalogue.offered(Sample.carbon(.high)) == Sample.carbon(.high))
    }

    @Test func aChoiceBecomesOneTheServerTakes() async {
        let catalogue = ModelCatalogue(service: account(.anthropic, .google))
        let dropped = ModelChoice(provider: .google, id: "gemini-3-pro", effort: .max)
        #expect(catalogue.offered(dropped) == dropped)
        await catalogue.answer.refresh()
        #expect(catalogue.offered(dropped) == Sample.carbon(.high))
        let replaced = ModelChoice(provider: .anthropic, id: "claude-sonnet-5-5", effort: .medium)
        #expect(catalogue.offered(replaced) == Sample.opus(.medium))
        #expect(catalogue.efforts(for: dropped).isEmpty)
        #expect(catalogue.offered(Sample.sonnet(.max)) == Sample.sonnet(.max))
        #expect(catalogue.offered(Sample.carbon()) == Sample.carbon())
        #expect(catalogue.offered(Sample.carbon(.low)) == Sample.carbon(.low))
        #expect(catalogue.offered(Sample.carbon(.max)) == Sample.carbon(.high))
        #expect(catalogue.efforts(for: Sample.carbon()) == [.low, .medium, .high])
    }

    @Test func theLastAnswerIsKeptAndAFailureLeavesItShowing() async {
        let service = SampleService(SampleState())
        service.onNext(.models, .fail(.noAnswer))
        let first = ModelCatalogue(service: service, kept: folder.kept)
        await first.answer.refresh()
        #expect(first.answer.state == .failed(.noAnswer))
        await cancelled(service, .models) { await first.answer.refresh() }
        #expect(first.answer.state == .failed(.noAnswer))
        await first.answer.refresh()
        #expect(first.answer.error == nil)

        let second = ModelCatalogue(service: service, kept: folder.kept)
        #expect(second.answer.state == first.answer.state)
        service.onNext(.models, .fail(.noAnswer))
        await second.answer.refresh()
        #expect(second.answer.state == first.answer.state)
        #expect(second.answer.error == .noAnswer)
    }
}

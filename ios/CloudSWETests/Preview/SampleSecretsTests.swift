import Testing

@testable import CloudSWE

struct SampleSecretsTests {
    @Test func theSampleServiceRecordsOnlyHowLongASecretIs() async throws {
        let secret = "sk-not-for-the-log"
        let service = SampleService(.inbox)
        let session = try service.chat("Wire up Stripe checkout")
        let request = try #require(session.secretRequests.first)
        _ = try await service.answerSecretRequest(request.id, in: session.id, .provide(value: secret))
        _ = try await service.setNetworkSecret("STRIPE_API_KEY", in: "staging", to: secret)
        _ = try await service.setModelCredential(.anthropic, to: secret)
        #expect(service.calls.count == 3)
        #expect(!"\(service.calls)".contains(secret))
        #expect("\(service.calls)".contains("\(secret.count)"))
    }
}

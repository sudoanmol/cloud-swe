import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct DeviceModelTests {
    private let session = SampleState.darkModeChat.id
    private let live = Device.Live(stream: .whep(URL(string: "https://stream.example.test/play/1")!), model: "iPhone 17 Pro")

    @Test func aLiveDeviceStartsAPlayerAndAnOffOneSaysSo() async {
        let service = service(.live(live))
        let model = DeviceModel(session: session, service: service)

        #expect(model.phase == .loading)
        await model.load()
        #expect(model.phase == .live(live))
        #expect(model.player == 1)

        // Showing the sheet again never asks a second time by itself.
        await model.load()
        #expect(service.calls(to: .device).count == 1)

        let off = DeviceModel(session: session, service: self.service(.off))
        await off.load()
        #expect(off.phase == .off)
        #expect(off.player == 0)
    }

    @Test func aStreamThatEndsAsksAgainAndFindsTheDeviceStopped() async {
        let service = service(.live(live))
        let model = DeviceModel(session: session, service: service)
        await model.load()
        model.streamPlayed()

        service.update { $0.device = .off }
        await model.streamEnded()
        #expect(model.phase == .off)
        #expect(service.calls(to: .device).count == 2)

        // Nothing is playing now, so a late message from the old player asks nothing.
        await model.streamEnded()
        #expect(service.calls(to: .device).count == 2)
    }

    @Test func aLiveDeviceWhoseStreamNeverPlaysGetsOneMoreTryThenStops() async {
        let service = service(.live(live))
        let model = DeviceModel(session: session, service: service)
        await model.load()

        await model.streamEnded()
        #expect(model.phase == .live(live))
        #expect(model.player == 2)

        await model.streamEnded()
        #expect(model.phase == .unavailable)
        #expect(service.calls(to: .device).count == 2)

        // Try again starts over, with its own second try.
        await model.retry()
        #expect(model.phase == .live(live))
        #expect(model.player == 3)
        await model.streamEnded()
        #expect(model.player == 4)
    }

    @Test func aStreamThatPlayedAndDroppedReconnectsEachTime() async {
        let model = DeviceModel(session: session, service: service(.live(live)))
        await model.load()

        for player in 2...4 {
            model.streamPlayed()
            await model.streamEnded()
            #expect(model.phase == .live(live))
            #expect(model.player == player)
        }
    }

    @Test func aFailedReadOrAnUnknownStateIsUnavailable() async {
        let failing = service(.off)
        failing.onEvery(.device, .fail(.refusal(.deviceUnreachable)))
        let failed = DeviceModel(session: session, service: failing)
        await failed.load()
        #expect(failed.phase == .unavailable)

        let newer = Device.unknown(UnknownVariant(tag: "starting", json: .object(["state": .string("starting")])))
        let unknown = DeviceModel(session: session, service: service(newer))
        await unknown.load()
        #expect(unknown.phase == .unavailable)
    }

    private func service(_ device: Device) -> SampleService {
        var state = SampleState.chats
        state.device = device
        return SampleService(state)
    }
}

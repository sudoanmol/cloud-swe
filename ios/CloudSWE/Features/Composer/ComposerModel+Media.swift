import Foundation
import UIKit

/// Reads one picked image's bytes, such as a `PhotosPickerItem`'s.
typealias ComposerImageSource = @Sendable () async throws -> Data

/// Dictation in progress. The words show in the composer as they are heard; nothing is typed in until done.
struct ComposerListening: Equatable {
    /// The composer's text when listening began; the words heard go after it.
    let before: String
    var settled = ""
    var volatile = ""

    /// The text before, then the settled words; the volatile ones follow in grey.
    var settledText: String { Self.join(before, settled) }
    var fullText: String { Self.join(before, settled + volatile) }

    private static func join(_ before: String, _ heard: String) -> String {
        let heard = heard.trimmingCharacters(in: .whitespaces)
        if before.isEmpty || heard.isEmpty { return before + heard }
        return before.last?.isWhitespace == true ? before + heard : before + " " + heard
    }
}

extension ComposerModel {
    // MARK: Images

    var imageRoom: Int { max(0, AttachmentLimits.perMessage - draft.images.count) }

    /// Adds picked images, at most five in the composer; more are left out. Each gets its attachment ID now and is
    /// made ready off the main actor.
    func addImages(_ sources: [ComposerImageSource]) {
        for source in sources.prefix(imageRoom) {
            let id = AttachmentID.random()
            draft.images.append(ComposerImage(id: id, state: .loading))
            Task {
                do {
                    let files = try await ComposerImageMaker.make(from: try await source())
                    updateImage(id) {
                        $0.state = .ready(OutboxImage(id: id, model: files.model, original: files.original))
                        $0.thumbnail = UIImage(cgImage: files.thumbnail)
                    }
                } catch {
                    updateImage(id) { $0.state = .failed }
                    notice = Self.message(for: error)
                }
            }
        }
    }

    func removeImage(_ id: AttachmentID) {
        draft.images.removeAll { $0.id == id }
    }

    /// Brings back images a message already uploaded, under their IDs. Their model copies are fetched and sent
    /// again byte for byte, which the server treats as the same upload.
    func fetch(_ ids: [AttachmentID], in session: SessionID) {
        draft.images.append(contentsOf: fetching(ids, in: session))
    }

    /// Placeholders for images fetched back by ID, each filled in wherever it is by then: in the composer or in the
    /// kept draft. None on the new-chat screen, which has no chat to fetch from.
    private func fetching(_ ids: [AttachmentID], in session: SessionID) -> [ComposerImage] {
        guard case .chat(_, let service) = target else { return [] }
        return ids.map { id in
            Task {
                do {
                    let bytes = try await service.attachment(id, in: session, original: false)
                    guard let type = ImageMediaType(rawValue: bytes.mediaType) else {
                        throw ComposerImageError.unreadable
                    }
                    let thumbnail = await ComposerImageMaker.thumbnail(of: bytes.data)
                    updateImage(id) {
                        $0.state = .ready(OutboxImage(id: id, model: OutboxImageFile(data: bytes.data, mediaType: type)))
                        $0.thumbnail = thumbnail.map { UIImage(cgImage: $0) }
                    }
                } catch {
                    updateImage(id) { $0.state = .failed }
                    notice = "An image couldn't be brought back. Remove it, or add it again."
                }
            }
            return ComposerImage(id: id, state: .loading)
        }
    }

    /// A message the server refused with no one waiting, such as one sent again after a relaunch: it comes back with
    /// its images like any refused message, and their thumbnails are made off the main actor. An image the outbox
    /// held no file for, such as a steered queued message's, which named the session's images by ID, is fetched back.
    func giveBack(_ returned: OutboxReturned) {
        let files = Dictionary(returned.images.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let named = returned.message.attachments ?? returned.images.map(\.id)
        let fetched = Dictionary(
            fetching(named.filter { files[$0] == nil }, in: returned.session).map { ($0.id, $0) },
            uniquingKeysWith: { first, _ in first })
        let images = named.compactMap { id in files[id].map { ComposerImage(id: id, state: .ready($0)) } ?? fetched[id] }
        putBack(ComposerDraft(text: returned.message.text, images: images), because: returned.error)
        for image in returned.images {
            Task {
                let thumbnail = await ComposerImageMaker.thumbnail(of: image.model.data)
                updateImage(image.id) { $0.thumbnail = thumbnail.map { UIImage(cgImage: $0) } }
            }
        }
    }

    /// Changes an image wherever it is now: in the composer or in the kept draft.
    private func updateImage(_ id: AttachmentID, _ change: (inout ComposerImage) -> Void) {
        var saved = self.saved
        if let index = saved.draft.images.firstIndex(where: { $0.id == id }) { change(&saved.draft.images[index]) }
        if let index = saved.kept?.images.firstIndex(where: { $0.id == id }) { change(&saved.kept!.images[index]) }
        self.saved = saved
    }

    // MARK: Voice

    /// Starts dictation. Words appear as they are heard; voice never sends by itself.
    func startListening() {
        guard voice == .idle else { return }
        let id = UUID()
        let transcriber = makeTranscriber()
        notice = nil
        wave = DSVoiceWaveTrack(barDuration: VoiceMeter.slot)
        setVoice(.active(ComposerListening(before: text)))
        let task = Task {
            do {
                let events = try await transcriber.start()
                // Getting ready can take a while; if the person left or tapped ✕ meanwhile, turn the mic off here.
                guard voiceRuntime?.id == id else { return await transcriber.cancel() }
                if case .ending = voice { await transcriber.finish() }
                for try await event in events {
                    hear(event, id: id)
                }
                // Stream ended on its own (or after finish()): commit heard words and leave dictation cleanly.
                commitVoice(id: id)
            } catch {
                commitVoice(id: id, error: error)
            }
        }
        voiceRuntime = VoiceRuntime(id: id, transcriber: transcriber, task: task)
    }

    /// ✓: keeps every word heard in the composer. Re-entry while ending is a no-op.
    func finishListening() async {
        guard case .active(let state) = voice, let runtime = voiceRuntime else { return }
        setVoice(.ending(state))
        await runtime.transcriber.finish()
        await runtime.task.value
        commitVoice(id: runtime.id)
    }

    /// ✕: throws the words away.
    func cancelListening() {
        guard voice != .idle else { return }
        setVoice(.idle)
        let runtime = voiceRuntime
        voiceRuntime = nil
        runtime?.task.cancel()
        if let transcriber = runtime?.transcriber {
            Task { await transcriber.cancel() }
        }
    }

    private func commitVoice(id: UUID, error: (any Error)? = nil) {
        guard voiceRuntime?.id == id, let state = listening else { return }
        text = state.fullText
        setVoice(.idle)
        voiceRuntime = nil
        // A transcriber stopped while it was getting ready gives up with a cancellation: nothing went wrong.
        if let error, !(error is CancellationError) { notice = Self.message(for: error) }
    }

    private func hear(_ event: TranscriptionEvent, id: UUID) {
        guard voiceRuntime?.id == id else { return }
        switch event {
        case .words(let settled, let volatile):
            switch voice {
            case .active(var state):
                state.settled = settled
                state.volatile = volatile
                setVoice(.active(state))
            case .ending(var state):
                state.settled = settled
                state.volatile = volatile
                setVoice(.ending(state))
            case .idle:
                break
            }
        case .level(let level):
            // The wave reads its track once a frame, so a level changes nothing the composer observes.
            wave.hear(level)
        }
    }
}

#if DEBUG
import SwiftUI

extension GalleryCatalog {
    static var backgroundCommands: [GalleryEntry] {
        [
            GalleryEntry("background-commands") {
                commands(SampleState.retryChat)
            },
            GalleryEntry("background-commands", state: "empty") {
                commands(Sample.session(title: "Try the desktop in a sandbox", workspace: .running))
            },
            outputEntry("output"),
            outputEntry("failed") { $0.onEvery(.backgroundOutput, .fail(.noAnswer)) },
        ]
    }

    private static func commands(_ session: Session) -> some View {
        SheetSample {
            BackgroundCommandsScreen(session: session, service: SampleService(.chats), now: { Sample.now })
                .presentationBackground(DSColor.background)
                .presentationCornerRadius(DSRadius.sheet)
        }
    }

    /// The proxy test command's output, with its 14.2 s run.
    private static func outputEntry(
        _ state: String, prepare: @escaping (SampleService) -> Void = { _ in }
    ) -> GalleryEntry {
        GalleryEntry("background-commands", state: state) {
            let command = Sample.backgroundCommand(
                "pnpm --filter server test proxy",
                state: Sample.exited(code: 0, at: Sample.ago(minutes: 2)),
                startedAt: Sample.ago(minutes: 2).addingTimeInterval(-14.2))
            let session = Sample.session(workspace: .running, backgroundCommands: [command])
            let service = SampleService(.chats)
            let _ = service.update {
                $0.store(session)
                $0.outputs[command.id] = Sample.backgroundOutput(Sample.testOutput, command: command)
            }
            let _ = prepare(service)
            SheetSample {
                BackgroundOutputScreen(
                    sessionID: session.id, commandID: command.id.rawValue, service: service, now: { Sample.now })
                    .presentationBackground(DSColor.background)
                    .presentationCornerRadius(DSRadius.sheet)
            }
        }
    }
}
#endif

import SwiftUI

/// The chat's "…" actions (15, 15b), as a system `Menu`'s content. The transcript's header owns the button and the
/// presentation; this view is only what the menu holds.
///
/// Stop comes first and only while the composer says a stop belongs here. Rename asks in an alert, which the menu
/// presents on the window (see `ChatMenuAlert`). Archive leaves the chat once it is archived.
struct ChatMenu: View {
    @Environment(Navigator.self) private var navigator
    private let model: ChatMenuModel

    init(
        session: Session,
        store: SessionListStore,
        service: any CloudService,
        showsStop: Bool,
        stop: @escaping () -> Void
    ) {
        model = ChatMenuModel(session: session, store: store, service: service, showsStop: showsStop, stop: stop)
    }

    var body: some View {
        Group {
            if model.showsStop {
                Button(role: .destructive) {
                    model.stopRun()
                } label: {
                    Label("Stop the run", systemImage: "stop.fill")
                }
            }

            Button {
                model.beginRename()
                ChatMenuAlert.rename(model)
            } label: {
                Label("Rename", systemImage: "pencil")
            }

            Button {
                Task {
                    await model.compact()
                    presentFailure()
                }
            } label: {
                Label("Compact context", systemImage: "rectangle.compress.vertical")
            }
            .disabled(model.isCompacting)

            Button {
                Task {
                    if await model.archive() {
                        navigator.back()
                    } else {
                        presentFailure()
                    }
                }
            } label: {
                Label("Archive", systemImage: "archivebox")
            }
        }
    }

    private func presentFailure() {
        guard let failure = model.failure else { return }
        model.dismissFailure()
        ChatMenuAlert.failureAlert(failure)
    }
}

import SwiftUI

/// The chat's "…" actions as a system `Menu`'s content. The transcript's header owns the button and the
/// presentation; this view is only what the menu holds.
///
/// Stop comes first and only while the composer says a stop belongs here (`showsStop`), and goes to the composer
/// (`stop`), which puts the waiting messages back in the box. Archive leaves the chat at once, as the list already
/// moves it, and a refusal shows over wherever the person landed; an archived chat offers Unarchive instead, which
/// keeps it open and puts it back in Chats. The rename and failure alerts can't hang off a menu's content, which goes
/// away as the menu closes: whoever shows the chat adds `chatMenuAlerts(_:)` with the same model.
struct ChatMenu: View {
    @Environment(Navigator.self) private var navigator
    let model: ChatMenuModel
    let session: Session
    let showsStop: Bool
    let stop: () -> Void

    var body: some View {
        if showsStop {
            Button("Stop the run", systemImage: "stop.fill", role: .destructive, action: stop)
        }
        Button("Rename", systemImage: "pencil") { model.beginRename(session) }
        Button("Compact context", systemImage: "rectangle.compress.vertical") {
            Task { await model.compact(session) }
        }
        .disabled(model.isCompacting)
        if session.archivedAt == nil {
            Button("Archive", systemImage: "archivebox") {
                navigator.leave(chat: session.id)
                Task {
                    if let failure = await model.archive(session) { navigator.refusal = failure }
                }
            }
        } else {
            Button("Unarchive", systemImage: "square.and.arrow.up") {
                Task { await model.unarchive(session) }
            }
        }
    }
}

extension View {
    /// The chat menu's rename alert and its alert for a refused action.
    func chatMenuAlerts(_ model: ChatMenuModel) -> some View {
        modifier(ChatMenuAlerts(model: model))
    }
}

private struct ChatMenuAlerts: ViewModifier {
    @Bindable var model: ChatMenuModel

    func body(content: Content) -> some View {
        content
            .alert("Rename chat", isPresented: isPresent(\.renaming), presenting: model.renaming) { session in
                TextField("Title", text: $model.draft)
                Button("Cancel", role: .cancel) {}
                Button("Save") {
                    Task { await model.saveRename(of: session) }
                }
                .disabled(!model.canSaveRename)
            }
            .alert(model.failure?.title ?? "", isPresented: isPresent(\.failure), presenting: model.failure) { _ in
                Button("OK", role: .cancel) {}
            } message: { failure in
                Text(failure.message)
            }
    }

    private func isPresent<Value>(_ value: ReferenceWritableKeyPath<ChatMenuModel, Value?>) -> Binding<Bool> {
        Binding {
            model[keyPath: value] != nil
        } set: { presented in
            if !presented { model[keyPath: value] = nil }
        }
    }
}

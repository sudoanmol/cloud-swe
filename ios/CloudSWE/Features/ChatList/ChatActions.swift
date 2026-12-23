import SwiftUI

extension Navigator {
    /// Runs a change the person asked for. A refusal shows over whatever is on screen by the time it comes: archiving
    /// leaves the chat at once, and a menu has closed.
    func attempt(_ failure: String, _ change: () async throws -> Void) async {
        do {
            try await change()
        } catch is CancellationError {
        } catch {
            refusal = Refusal(title: failure, message: ServiceError(thrown: error).sentence)
        }
    }
}

/// What a chat's row and its "…" menu do to it.
struct ChatActions {
    let store: SessionListStore
    let navigator: Navigator

    func save(_ rename: ChatRename) async {
        guard let title = rename.newTitle, title != rename.title else { return }
        await navigator.attempt("Couldn't rename the chat") { try await store.rename(rename.id, to: title) }
    }

    func archive(_ id: SessionID) async {
        await navigator.attempt("Couldn't archive the chat") { try await store.archive(id) }
    }

    func unarchive(_ id: SessionID) async {
        await navigator.attempt("Couldn't unarchive the chat") { try await store.unarchive(id) }
    }

    func compact(_ chat: ChatModel) async {
        await navigator.attempt("Couldn't compact the context") { try await chat.compact() }
    }
}

/// A chat being renamed, and the title typed for it.
@Observable
final class ChatRename {
    let id: SessionID
    let title: String?
    var draft: String

    init(_ id: SessionID, title: String?) {
        self.id = id
        self.title = title
        draft = title ?? ""
    }

    /// The title as the server will keep it. Nil for a blank one, which can't be saved.
    var newTitle: String? { ChatText.renamed(draft) }
}

extension View {
    /// The rename alert, up while `rename` holds a chat.
    func renameAlert(_ rename: Binding<ChatRename?>, actions: ChatActions) -> some View {
        alert("Rename chat", isPresented: Binding(isPresent: rename), presenting: rename.wrappedValue) { renaming in
            TextField("Title", text: Bindable(renaming).draft)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                Task { await actions.save(renaming) }
            }
            .disabled(renaming.newTitle == nil)
        }
    }
}

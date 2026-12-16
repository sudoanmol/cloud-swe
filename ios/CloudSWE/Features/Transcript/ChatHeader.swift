import SwiftUI

/// The status line under the chat's title: "Running · cloud-swe".
nonisolated struct ChatHeaderStatus: Hashable, Sendable {
    let word: String
    let tone: DSStatusTone

    /// - Parameter holdsUncertainTool: a committed command's outcome is still unknown.
    init(session: Session, holdsUncertainTool: Bool) {
        let needsYou = session.questions.contains { $0.state == .pending }
            || session.secretRequests.contains { $0.state.known == .pending }
        self.init(
            run: session.run, needsYou: needsYou, holdsUncertainTool: holdsUncertainTool,
            isStarting: session.workspace.state.known == .starting, isArchived: session.archivedAt != nil)
    }

    /// The chat as its row in the list last said, for the header while the chat itself is on its way.
    init(listed: SessionSummary) {
        self.init(
            run: listed.run, needsYou: listed.openRequests > 0, holdsUncertainTool: false, isStarting: false,
            isArchived: listed.archivedAt != nil)
    }

    private init(run: RunState, needsYou: Bool, holdsUncertainTool: Bool, isStarting: Bool, isArchived: Bool) {
        switch run {
        case .failed:
            (word, tone) = ("Failed", .failed)
        case _ where needsYou:
            (word, tone) = ("Needs you", .needsYou)
        case .uncertain:
            (word, tone) = ("Checking", .needsYou)
        case _ where holdsUncertainTool:
            (word, tone) = ("Checking", .needsYou)
        case .retrying:
            (word, tone) = ("Retrying", .needsYou)
        case .running where isStarting:
            (word, tone) = ("Starting", .running)
        case .running:
            (word, tone) = ("Running", .running)
        case .cancelling:
            (word, tone) = ("Stopping", .running)
        // A settled chat opened from Archived says so, and its menu offers Unarchive.
        case .cancelled:
            (word, tone) = isArchived ? ("Archived", .idle) : ("Stopped", .idle)
        case .idle, .completed, .unknown:
            (word, tone) = isArchived ? ("Archived", .idle) : ("Done", .done)
        }
    }

    /// The status word, then the base repository's folder name when the chat has one.
    static func line(_ status: ChatHeaderStatus, session: Session) -> String {
        line(status, repository: (session.repos.first(where: \.base) ?? session.repos.first)?.path)
    }

    /// - Parameter repository: a path or an `owner/repo` name; its last part is shown.
    static func line(_ status: ChatHeaderStatus, repository: String?) -> String {
        let name = repository.map { String($0.split(separator: "/").last ?? Substring($0)) }
        return [status.word, name].compactMap(\.self).joined(separator: " · ")
    }
}

extension EnvironmentValues {
    /// The chat as the list last showed it. The chat's header shows its title and state from it until the chat's own
    /// session arrives, instead of nothing over a spinner.
    @Entry var listedChat: SessionSummary?
}

/// The floating header of 09: back, the title pill that pulls down the session panel, and "…" with the chat's actions.
struct ChatHeader<Menu: View>: View {
    @Environment(Navigator.self) private var navigator

    @Environment(\.listedChat) private var listed

    let session: Session?
    let holdsUncertainTool: Bool
    @ViewBuilder let menu: () -> Menu

    /// Where the title pill sits on screen, for the panel that grows out of it.
    @State private var pillFrame: CGRect?

    /// What the title pill says: the session's own words, or the list row's until the session has arrived.
    private var pill: (title: String, tone: DSStatusTone, line: String)? {
        if let session {
            let status = ChatHeaderStatus(session: session, holdsUncertainTool: holdsUncertainTool)
            return (session.title ?? "New chat", status.tone, ChatHeaderStatus.line(status, session: session))
        }
        guard let listed else { return nil }
        let status = ChatHeaderStatus(listed: listed)
        let line = ChatHeaderStatus.line(status, repository: listed.baseRepo?.name)
        return (listed.title ?? "New chat", status.tone, line)
    }

    var body: some View {
        GlassEffectContainer(spacing: DSSpacing.sm) {
            HStack(spacing: DSSpacing.sm) {
                DSGlassCircleButton(.back) { navigator.back() }

                if let pill {
                    // One pill for both, so it stays the same view when the session takes over from the list's row.
                    // Until the session arrives the pill only names the chat: its panel has nothing to show.
                    DSTitlePill(
                        title: pill.title, statusTone: pill.tone, statusText: pill.line,
                        action: session.map { session in { navigator.present(.sessionPanel(session.id), from: pillFrame) } }
                    )
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { pillFrame = $0 }
                } else {
                    Spacer(minLength: 0)
                }

                SwiftUI.Menu {
                    menu()
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(DSColor.textPrimary)
                        .frame(width: DSSize.circleButton, height: DSSize.circleButton)
                        .contentShape(Circle())
                        .dsGlassSurface(in: Circle(), interactive: true)
                }
                .accessibilityLabel("Chat actions")
                .disabled(session == nil)
            }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.xs)
    }
}

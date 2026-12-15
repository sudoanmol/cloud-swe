import SwiftUI

/// The status line under the chat's title: "Running · cloud-swe".
nonisolated struct ChatHeaderStatus: Hashable, Sendable {
    let word: String
    let tone: DSStatusTone

    /// - Parameter holdsUncertainTool: a committed command's outcome is still unknown.
    init(session: Session, holdsUncertainTool: Bool) {
        let needsYou = session.questions.contains { $0.state == .pending }
            || session.secretRequests.contains { $0.state.known == .pending }
        switch session.run {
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
        case .running where session.workspace.state.known == .starting:
            (word, tone) = ("Starting", .running)
        case .running:
            (word, tone) = ("Running", .running)
        case .cancelling:
            (word, tone) = ("Stopping", .running)
        // A settled chat opened from Archived says so, and its menu offers Unarchive.
        case .cancelled:
            (word, tone) = session.archivedAt == nil ? ("Stopped", .idle) : ("Archived", .idle)
        case .idle, .completed, .unknown:
            (word, tone) = session.archivedAt == nil ? ("Done", .done) : ("Archived", .idle)
        }
    }

    /// The status word, then the base repository's folder name when the chat has one.
    static func line(_ status: ChatHeaderStatus, session: Session) -> String {
        let repo = session.repos.first(where: \.base) ?? session.repos.first
        let name = repo.map { String($0.path.split(separator: "/").last ?? Substring($0.path)) }
        return [status.word, name].compactMap(\.self).joined(separator: " · ")
    }
}

/// The floating header of 09: back, the title pill that pulls down the session panel, and "…" with the chat's actions.
struct ChatHeader<Menu: View>: View {
    @Environment(Navigator.self) private var navigator

    let session: Session?
    let holdsUncertainTool: Bool
    @ViewBuilder let menu: () -> Menu

    /// Where the title pill sits on screen, for the panel that grows out of it.
    @State private var pillFrame: CGRect?

    var body: some View {
        GlassEffectContainer(spacing: DSSpacing.sm) {
            HStack(spacing: DSSpacing.sm) {
                DSGlassCircleButton(.back) { navigator.back() }

                if let session {
                    let status = ChatHeaderStatus(session: session, holdsUncertainTool: holdsUncertainTool)
                    DSTitlePill(
                        title: session.title ?? "New chat", statusTone: status.tone,
                        statusText: ChatHeaderStatus.line(status, session: session)
                    ) {
                        navigator.present(.sessionPanel(session.id), from: pillFrame)
                    }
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

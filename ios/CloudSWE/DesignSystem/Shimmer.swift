import SwiftUI

/// A highlight that sweeps across a live line of text, left to right, then rests before the next sweep: the mark of
/// work under way ("Thinking", "Running pnpm test"), in place of a spinner. Timed as T3 Code times its own: a 1.35 s
/// sweep and a 1.45 s rest.
///
/// It stands still under Reduce Motion and while the app isn't in front, and it never changes the text's layout: the
/// highlight is drawn over the text, masked to its glyphs.
struct DSShimmer: ViewModifier {
    nonisolated static let sweep: TimeInterval = 1.35
    nonisolated static let rest: TimeInterval = 1.45

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    let isActive: Bool

    func body(content: Content) -> some View {
        if isActive && !reduceMotion && scenePhase == .active {
            content.overlay {
                // 30 frames a second is smooth for a soft band, at half the work of every frame.
                TimelineView(.animation(minimumInterval: 1.0 / 30)) { context in
                    GeometryReader { proxy in
                        let band = max(proxy.size.width * 0.35, DSSize.minTapTarget)
                        let progress = Self.progress(at: context.date)
                        LinearGradient(
                            colors: [DSColor.shimmerHighlight.opacity(0), DSColor.shimmerHighlight,
                                DSColor.shimmerHighlight.opacity(0)],
                            startPoint: .leading, endPoint: .trailing
                        )
                        .frame(width: band)
                        .offset(x: -band + (proxy.size.width + band) * progress)
                    }
                }
                .mask { content }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
        } else {
            content
        }
    }

    /// How far the band has crossed at a time: 0 to 1 over the sweep, then held off the text through the rest.
    nonisolated static func progress(at date: Date) -> CGFloat {
        let cycle = sweep + rest
        let elapsed = date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: cycle)
        return elapsed < sweep ? CGFloat(elapsed / sweep) : 1
    }
}

extension View {
    /// Sweeps a highlight across this text while `isActive` (`DSShimmer`).
    func dsShimmer(_ isActive: Bool = true) -> some View {
        modifier(DSShimmer(isActive: isActive))
    }
}

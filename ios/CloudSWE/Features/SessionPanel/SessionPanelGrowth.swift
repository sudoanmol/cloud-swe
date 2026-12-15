import SwiftUI

extension EnvironmentValues {
    /// How far the session panel has grown out of the chat's title pill: 0 is the pill, 1 the whole card. It passes
    /// 1 for a moment when the spring overshoots.
    @Entry var panelGrowth: CGFloat = 1
    /// Where the title pill sits on screen. Nil where there is no pill to grow from, such as the gallery.
    @Entry var panelSource: CGRect?
}

extension AnyTransition {
    /// The session panel grows out of the title pill that opened it, and shrinks back into it.
    static var panelGrowth: AnyTransition {
        .modifier(active: PanelGrowthModifier(growth: 0), identity: PanelGrowthModifier(growth: 1))
    }
}

/// Hands the transition's progress to the panel's card, which draws its own outline from it: the card's shadow and
/// margins sit outside that outline, so the transition can't clip the view from here.
private struct PanelGrowthModifier: ViewModifier, Animatable {
    nonisolated var growth: CGFloat

    nonisolated var animatableData: CGFloat {
        get { growth }
        set { growth = newValue }
    }

    func body(content: Content) -> some View {
        content.environment(\.panelGrowth, growth)
    }
}

/// The card's outline on its way from the pill's frame to its own.
nonisolated struct PanelGrowthShape: Shape {
    let growth: CGFloat
    /// The pill's frame in the card's coordinates.
    let source: CGRect?

    func path(in rect: CGRect) -> Path {
        guard let source else {
            return RoundedRectangle(cornerRadius: DSRadius.dock, style: .continuous).path(in: rect)
        }
        func between(_ start: CGFloat, _ end: CGFloat) -> CGFloat { start + (end - start) * growth }
        let frame = CGRect(
            x: between(source.minX, rect.minX), y: between(source.minY, rect.minY),
            width: max(0, between(source.width, rect.width)), height: max(0, between(source.height, rect.height)))
        let radius = between(min(source.height / 2, DSRadius.dock), DSRadius.dock)
        return RoundedRectangle(cornerRadius: max(0, radius), style: .continuous).path(in: frame)
    }
}

/// The session panel's card: its fill, border and shadow, drawn along the outline that grows out of the title pill.
/// What the card holds fades in once the outline has room for it.
struct PanelCardChrome: ViewModifier {
    @Environment(\.panelGrowth) private var growth
    @Environment(\.panelSource) private var source

    func body(content: Content) -> some View {
        content
            .opacity(source == nil ? 1 : min(1, max(0, (growth - 0.15) / 0.45)))
            .background { outline { $0.fill(DSColor.surfaceElevated) } }
            // The elevated surface lets a little through; over a chat the text behind would show in the card.
            .background { outline { $0.fill(DSColor.background) } }
            .mask { outline { $0.fill(.black) } }
            .overlay { outline { $0.stroke(DSColor.glassBorder, lineWidth: DSSize.hairline) } }
            .shadow(color: DSColor.shadow, radius: 24, x: 0, y: 18)
            // The first moments blend the card into the glass pill under it. With no pill it simply fades.
            .opacity(source == nil ? min(1, max(0, growth)) : min(1, max(0, growth / 0.12)))
    }

    private func outline(@ViewBuilder _ draw: @escaping (PanelGrowthShape) -> some View) -> some View {
        GeometryReader { proxy in
            let frame = proxy.frame(in: .global)
            draw(PanelGrowthShape(growth: growth, source: source?.offsetBy(dx: -frame.minX, dy: -frame.minY)))
        }
    }
}

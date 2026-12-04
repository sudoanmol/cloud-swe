import SwiftUI

/// The GitHub octocat from the board's own 16 × 16 outline, drawn as one filled shape so it takes the button's ink.
struct GitHubMark: View {
    var body: some View {
        GeometryReader { proxy in
            mark(in: proxy.size)
                .fill(DSColor.textOnInverted)
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityHidden(true)
    }

    private func mark(in size: CGSize) -> Path {
        let scale = size.width / 16

        func point(x: CGFloat, y: CGFloat) -> CGPoint {
            CGPoint(x: x * scale, y: y * scale)
        }

        var path = Path()
        path.move(to: point(x: 8, y: 0))
        path.addCurve(to: point(x: 0, y: 8), control1: point(x: 3.58, y: 0), control2: point(x: 0, y: 3.58))
        path.addCurve(to: point(x: 5.47, y: 15.59), control1: point(x: 0, y: 11.54), control2: point(x: 2.29, y: 14.53))
        path.addCurve(to: point(x: 6.02, y: 15.21), control1: point(x: 5.87, y: 15.66), control2: point(x: 6.02, y: 15.42))
        path.addCurve(to: point(x: 6.01, y: 13.72), control1: point(x: 6.02, y: 15.02), control2: point(x: 6.01, y: 14.39))
        path.addCurve(to: point(x: 3.32, y: 12.78), control1: point(x: 4, y: 14.09), control2: point(x: 3.48, y: 13.23))
        path.addCurve(to: point(x: 2.5, y: 11.65), control1: point(x: 3.23, y: 12.55), control2: point(x: 2.84, y: 11.84))
        path.addCurve(to: point(x: 2.49, y: 11.12), control1: point(x: 2.22, y: 11.5), control2: point(x: 1.82, y: 11.13))
        path.addCurve(to: point(x: 3.72, y: 11.94), control1: point(x: 3.12, y: 11.11), control2: point(x: 3.57, y: 11.7))
        path.addCurve(to: point(x: 6.05, y: 12.6), control1: point(x: 4.44, y: 13.15), control2: point(x: 5.59, y: 12.81))
        path.addCurve(to: point(x: 6.56, y: 11.53), control1: point(x: 6.12, y: 12.08), control2: point(x: 6.33, y: 11.73))
        path.addCurve(to: point(x: 2.92, y: 7.58), control1: point(x: 4.78, y: 11.33), control2: point(x: 2.92, y: 10.64))
        path.addCurve(to: point(x: 3.74, y: 5.43), control1: point(x: 2.92, y: 6.71), control2: point(x: 3.23, y: 5.99))
        path.addCurve(to: point(x: 3.82, y: 3.31), control1: point(x: 3.66, y: 5.23), control2: point(x: 3.38, y: 4.41))
        path.addCurve(to: point(x: 6.02, y: 4.13), control1: point(x: 3.82, y: 3.31), control2: point(x: 4.49, y: 3.1))
        path.addCurve(to: point(x: 8.02, y: 3.86), control1: point(x: 6.66, y: 3.95), control2: point(x: 7.34, y: 3.86))
        path.addCurve(to: point(x: 10.02, y: 4.13), control1: point(x: 8.7, y: 3.86), control2: point(x: 9.38, y: 3.95))
        path.addCurve(to: point(x: 12.22, y: 3.31), control1: point(x: 11.55, y: 3.09), control2: point(x: 12.22, y: 3.31))
        path.addCurve(to: point(x: 12.3, y: 5.43), control1: point(x: 12.66, y: 4.41), control2: point(x: 12.38, y: 5.23))
        path.addCurve(to: point(x: 13.12, y: 7.58), control1: point(x: 12.81, y: 5.99), control2: point(x: 13.12, y: 6.7))
        path.addCurve(to: point(x: 9.47, y: 11.53), control1: point(x: 13.12, y: 10.65), control2: point(x: 11.25, y: 11.33))
        path.addCurve(to: point(x: 10.01, y: 13.01), control1: point(x: 9.76, y: 11.78), control2: point(x: 10.01, y: 12.26))
        path.addCurve(to: point(x: 10, y: 15.21), control1: point(x: 10.01, y: 14.08), control2: point(x: 10, y: 14.94))
        path.addCurve(to: point(x: 10.55, y: 15.59), control1: point(x: 10, y: 15.42), control2: point(x: 10.15, y: 15.67))
        path.addCurve(to: point(x: 16, y: 8), control1: point(x: 13.806, y: 14.491), control2: point(x: 15.999, y: 11.437))
        path.addCurve(to: point(x: 8, y: 0), control1: point(x: 16, y: 3.58), control2: point(x: 12.42, y: 0))
        path.closeSubpath()
        return path
    }
}

/// The sign-in screen's terminal prompt from the board's 24 × 24 outline: a chevron and a caret, stroked, not filled.
struct TerminalMark: View {
    var body: some View {
        GeometryReader { proxy in
            prompt(in: proxy.size)
                .stroke(
                    DSColor.textOnAccent,
                    style: StrokeStyle(lineWidth: 2.2 * proxy.size.width / 24, lineCap: .round, lineJoin: .round)
                )
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityHidden(true)
    }

    private func prompt(in size: CGSize) -> Path {
        let scale = size.width / 24

        func point(x: CGFloat, y: CGFloat) -> CGPoint {
            CGPoint(x: x * scale, y: y * scale)
        }

        var path = Path()
        path.move(to: point(x: 5, y: 16))
        path.addLine(to: point(x: 10, y: 12))
        path.addLine(to: point(x: 5, y: 8))
        path.move(to: point(x: 12, y: 18))
        path.addLine(to: point(x: 19, y: 18))
        return path
    }
}

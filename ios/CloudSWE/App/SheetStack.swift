import SwiftUI

/// Shows the navigator's sheet at `depth`, and gives that sheet the same modifier one deeper, so sheets stack as
/// far as the navigator asks.
struct SheetStack<Sheet: View>: ViewModifier {
    let navigator: Navigator
    var depth = 0
    @ViewBuilder let sheet: (Presented) -> Sheet

    func body(content: Content) -> some View {
        content.sheet(item: item) { presented in
            sheet(presented)
                .modifier(SheetStack(navigator: navigator, depth: depth + 1, sheet: sheet))
                .environment(navigator)
        }
    }

    private var item: Binding<Presented?> {
        Binding {
            navigator.presented.indices.contains(depth) ? navigator.presented[depth] : nil
        } set: { shown in
            if shown == nil { navigator.dismissSheets(from: depth) }
        }
    }
}

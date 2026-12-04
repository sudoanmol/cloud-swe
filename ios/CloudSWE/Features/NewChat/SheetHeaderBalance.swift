import SwiftUI

/// The empty side of a `DSSheetHeader` that has one button. The header centres its title between two sides, and an
/// `EmptyView` side takes no width, so the title would sit off centre.
struct SheetHeaderBalance: View {
    var body: some View {
        Color.clear
            .frame(width: DSSize.circleButton, height: DSSize.circleButton)
            .accessibilityHidden(true)
    }
}

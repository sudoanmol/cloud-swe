import SwiftUI

@main
struct CloudSWEApp: App {
    private let options = LaunchOptions.current

    init() {
        DesignSystem.registerFonts()
        #if DEBUG
        FrameWatch.start()
        #endif
    }

    var body: some Scene {
        WindowGroup {
            RootView(options: options)
                .preferredColorScheme(options.theme)
        }
    }
}

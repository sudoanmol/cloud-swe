import SwiftUI

@main
struct CloudSWEApp: App {
    private let options = LaunchOptions.current

    init() {
        DesignSystem.registerFonts()
        DesignSystem.styleSystemChrome()
        #if DEBUG
        FrameWatch.start()
        #endif
    }

    var body: some Scene {
        WindowGroup {
            #if DEBUG
            // Unit tests run inside the app. Start blank so a signed-in Simulator makes no calls to the real server.
            if LaunchOptions.isHostingTests {
                Color.clear
            } else {
                RootView(options: options).dsDefaultFont()
            }
            #else
            RootView(options: options).dsDefaultFont()
            #endif
        }
    }
}

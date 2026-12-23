import SwiftUI

@main
struct CloudSWEApp: App {
    init() {
        DesignSystem.styleSystemChrome()
        #if DEBUG
        FrameWatch.start()
        #endif
    }

    var body: some Scene {
        WindowGroup {
            // Unit tests run inside the app. Start blank so a signed-in Simulator makes no calls to the real server.
            if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil {
                RootView().font(DSType.body)
            }
        }
    }
}

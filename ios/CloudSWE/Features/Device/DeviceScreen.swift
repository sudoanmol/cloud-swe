import SwiftUI

/// The chat's cloud device, live: a sheet over the chat that plays the device's screen while the agent drives it.
/// It reads the device when it opens and again when the stream ends, and says so when no device is up.
struct DeviceScreen: View {
    @Environment(\.dismiss) private var dismiss
    @State private var model: DeviceModel
    /// The stream's size in the device's pixels, known from its first frame; until then a phone's shape stands in.
    @State private var frame: CGSize?

    init(session: SessionID, service: any CloudService) {
        _model = State(initialValue: DeviceModel(session: session, service: service))
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(DSColor.background)
        .presentationDetents([.fraction(0.83), .large])
        .presentationDragIndicator(.visible)
        .task { await model.load() }
    }

    private var header: some View {
        DSSheetHeader(title: "Device", showsGrabber: false) {
            EmptyView()
        } trailing: {
            DSGlassCircleButton(.close, appearance: .muted) { dismiss() }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.sm)
    }

    @ViewBuilder private var content: some View {
        switch model.phase {
        case .loading:
            DSEmptyStateView(isLoading: true, title: "Checking the device")
        case .off:
            DSEmptyStateView(systemImage: "iphone.slash", title: DeviceText.off)
        case .unavailable:
            DSEmptyStateView(
                systemImage: "iphone.slash", title: "Couldn't show the device",
                message: "Check your connection, then try again.", actionTitle: "Try again"
            ) {
                Task { await model.retry() }
            }
        case .live(let live):
            self.live(live)
        }
    }

    private func live(_ live: Device.Live) -> some View {
        VStack(spacing: DSSpacing.md) {
            screen(live.stream)
            caption(live)
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.md)
        .padding(.bottom, DSSpacing.lg)
    }

    /// The device's screen at its own shape, as large as the sheet allows.
    private func screen(_ stream: DeviceStream) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous)
                .fill(DSColor.surfaceSubtle)
            if frame == nil {
                ProgressView()
                    .accessibilityLabel("Connecting to the device")
            }
            if case .whep(let url) = stream {
                DevicePlayerView(url: url) { event in
                    switch event {
                    case .playing(let width, let height):
                        frame = CGSize(width: width, height: height)
                        model.streamPlayed()
                    case .ended:
                        frame = nil
                        Task { await model.streamEnded() }
                    }
                }
                .id(model.player)
                .opacity(frame == nil ? 0 : 1)
            }
        }
        .aspectRatio(frame ?? DeviceText.phoneShape, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
        // A light screen on the light sheet has no edge of its own.
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous)
                .strokeBorder(DSColor.separator, lineWidth: DSSize.hairline)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(frame == nil ? "Connecting to the device" : "The device's screen, live")
    }

    private func caption(_ live: Device.Live) -> some View {
        HStack(spacing: DSSpacing.xs) {
            DSStatusDot(tone: .success, size: .small)
                .accessibilityHidden(true)
            Text(DeviceText.caption(model: live.model))
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textSecondary)
                .lineLimit(1)
        }
    }
}

/// The words the Device row and sheet share.
nonisolated enum DeviceText {
    static let live = "Live"
    static let off = "Not live"

    /// An iPhone's screen, which the player takes until the stream's first frame gives the real size.
    static let phoneShape = CGSize(width: 9, height: 19.5)

    static func caption(model: String?) -> String {
        model.map { "\(live) · \($0)" } ?? live
    }
}

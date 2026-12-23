import SwiftUI
import Testing
import UIKit

@testable import CloudSWE

/// A view in a window of its own, read and pressed the way VoiceOver does: for what a screen says and does that no
/// type under it knows.
final class OnScreen {
    private let window: UIWindow

    init(_ view: some View) {
        Self.turnOnAccessibility
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIHostingController(rootView: view)
        window.isHidden = false
        window.layoutIfNeeded()
    }

    isolated deinit { window.isHidden = true }

    /// What VoiceOver reads, in order.
    var labels: [String] { elements.compactMap(\.accessibilityLabel) }
    /// The alert over the view.
    var alert: UIAlertController? { window.rootViewController?.presentedViewController as? UIAlertController }

    var picture: UIImage {
        UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
    }

    func element(_ label: String) -> NSObject? { elements.first { $0.accessibilityLabel == label } }

    /// Waits up to five seconds for an element read as `label`.
    @discardableResult
    func find(_ label: String, sourceLocation: SourceLocation = #_sourceLocation) async throws -> NSObject {
        try await wait("\(label), in \(self.labels)", sourceLocation: sourceLocation) { self.element(label) != nil }
        return try #require(element(label), sourceLocation: sourceLocation)
    }

    func press(_ label: String, sourceLocation: SourceLocation = #_sourceLocation) async throws {
        _ = try await find(label, sourceLocation: sourceLocation).accessibilityActivate()
    }

    /// Types into the first text field.
    func type(_ text: String) throws {
        let field = try #require(Self.views(in: window).compactMap { $0 as? UITextField }.first)
        field.text = text
        field.sendActions(for: .editingChanged)
    }

    /// Scrolls the first list to its end, where a lazy one then builds its last rows.
    func scrollToEnd() {
        guard let list = Self.views(in: window).lazy.compactMap({ $0 as? UIScrollView }).first else { return }
        list.contentOffset.y = list.contentSize.height - list.bounds.height + list.adjustedContentInset.bottom
        list.layoutIfNeeded()
    }

    func wait(
        _ what: @autoclosure () -> String = "the condition", sourceLocation: SourceLocation = #_sourceLocation, for condition: () -> Bool
    ) async throws {
        try await waitUntil(condition, otherwise: "Never on screen: \(what())", sourceLocation: sourceLocation)
    }

    private var elements: [NSObject] {
        window.layoutIfNeeded()
        return Self.elements(in: window)
    }

    private static func elements(in object: NSObject) -> [NSObject] {
        if object.isAccessibilityElement { return [object] }
        if let view = object as? UIView, view.accessibilityElementsHidden || view.isHidden { return [] }
        let children = object.accessibilityElements?.compactMap { $0 as? NSObject } ?? (object as? UIView)?.subviews ?? []
        return children.flatMap(elements(in:))
    }

    private static func views(in view: UIView) -> [UIView] { [view] + view.subviews.flatMap(views(in:)) }

    /// SwiftUI makes its accessibility tree only for an assistive app or an automation, so the tests say they are one.
    private static let turnOnAccessibility: Void = {
        let library = dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW)
        typealias Enable = @convention(c) (Int32) -> Void
        guard let symbol = dlsym(library, "_AXSSetAutomationEnabled") else { return }
        unsafeBitCast(symbol, to: Enable.self)(1)
    }()
}

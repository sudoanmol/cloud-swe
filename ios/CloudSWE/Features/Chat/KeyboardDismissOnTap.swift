import SwiftUI
import UIKit

/// Goes in the background of a scroll view's content. A SwiftUI tap gesture never hears a tap on an answer: its
/// selectable text is a UIKit text view that keeps the touch. A recogniser on the scroll view itself hears every
/// touch inside it, and none on the dock, which sits outside it.
struct KeyboardDismissOnTap: UIViewRepresentable {
    func makeUIView(context: Context) -> Probe { Probe() }

    func updateUIView(_ view: Probe, context: Context) {}

    final class Probe: UIView, UIGestureRecognizerDelegate {
        private weak var scrollView: UIScrollView?
        private lazy var tap: UITapGestureRecognizer = {
            let tap = UITapGestureRecognizer(target: self, action: #selector(dismiss))
            // The tap still reaches what was tapped: a link opens, a step unfolds.
            tap.cancelsTouchesInView = false
            tap.delegate = self
            return tap
        }()

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            scrollView?.removeGestureRecognizer(tap)
            scrollView = nil
            guard window != nil else { return }
            var view = superview
            while let current = view, !(current is UIScrollView) { view = current.superview }
            scrollView = view as? UIScrollView
            scrollView?.addGestureRecognizer(tap)
        }

        @objc private func dismiss() {
            window?.endEditing(true)
        }

        func gestureRecognizer(
            _ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
        ) -> Bool { true }
    }
}

extension UIApplication {
    /// Lowers the keyboard, whichever field holds it.
    func dismissKeyboard() {
        sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}

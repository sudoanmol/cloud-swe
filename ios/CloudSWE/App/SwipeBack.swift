import SwiftUI
import UIKit

/// Goes in the background of a navigation stack's root. The pushed screens hide the system's navigation bar to draw
/// their own header, and the system then refuses both of its swipes back: the one from the left edge and the one
/// that starts anywhere in the content. This gives both back to the whole stack, so a swipe goes back from any
/// pushed screen as the back button does.
struct SwipeBack: UIViewRepresentable {
    func makeUIView(context: Context) -> Probe { Probe() }

    func updateUIView(_ view: Probe, context: Context) {}

    final class Probe: UIView {
        private var answers: Answers?

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            // The root leaves the window while a screen covers it, and the swipes must still work then: once found,
            // the stack keeps these answers for good.
            guard window != nil, answers == nil else { return }
            var responder: UIResponder? = self
            while let current = responder, !(current is UINavigationController) { responder = current.next }
            guard let navigation = responder as? UINavigationController,
                let edge = navigation.interactivePopGestureRecognizer, let system = edge.delegate
            else { return }
            let answers = Answers(navigation: navigation, system: system)
            self.answers = answers
            edge.delegate = answers
            navigation.interactiveContentPopGestureRecognizer?.delegate = answers
        }
    }

    /// Stands in for the system's delegate on both swipes. The system's delegate turns a touch away before the
    /// swipe sees it while the bar is hidden, in an answer only it can give, so it can't stay the delegate. Every
    /// answer a delegate gives in public still comes from it.
    final class Answers: NSObject, UIGestureRecognizerDelegate {
        private weak var navigation: UINavigationController?
        private let system: UIGestureRecognizerDelegate

        init(navigation: UINavigationController, system: UIGestureRecognizerDelegate) {
            self.navigation = navigation
            self.system = system
        }

        /// Only with a screen to go back from, and never during a push or pop: a swipe begun at the root or in the
        /// middle of a transition leaves the stack stuck.
        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard let navigation, navigation.viewControllers.count > 1, navigation.transitionCoordinator == nil
            else { return false }
            return system.gestureRecognizerShouldBegin?(recognizer) ?? true
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            system.gestureRecognizer?(recognizer, shouldReceive: touch) ?? true
        }

        func gestureRecognizer(
            _ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
        ) -> Bool {
            system.gestureRecognizer?(recognizer, shouldRecognizeSimultaneouslyWith: other) ?? false
        }

        func gestureRecognizer(
            _ recognizer: UIGestureRecognizer, shouldRequireFailureOf other: UIGestureRecognizer
        ) -> Bool {
            system.gestureRecognizer?(recognizer, shouldRequireFailureOf: other) ?? false
        }
    }
}

import UIKit

/// The chat menu's two alerts. SwiftUI can't present an alert from a menu's content: the menu tears its content down
/// before the alert goes up, so the system's own alert is presented on the key window instead.
@MainActor
enum ChatMenuAlert {
    /// Asks for a new title and saves it through the model. The alert stays up when the save is refused, showing why.
    static func rename(_ model: ChatMenuModel) {
        let alert = UIAlertController(title: "Rename chat", message: nil, preferredStyle: .alert)
        alert.addTextField { field in
            field.text = model.draft
            field.placeholder = "Title"
            field.clearButtonMode = .whileEditing
        }
        let field = alert.textFields?.first
        let save = UIAlertAction(title: "Save", style: .default) { _ in
            model.draft = field?.text ?? ""
            Task {
                await model.saveRename()
                guard let failure = model.failure else { return }
                model.dismissFailure()
                // The rename alert is still dismissing; give it a moment before the next one goes up.
                try? await Task.sleep(for: .milliseconds(450))
                failureAlert(failure)
            }
        }
        save.isEnabled = model.canSaveRename
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        alert.addAction(save)
        field?.addAction(
            UIAction { _ in
                model.draft = field?.text ?? ""
                save.isEnabled = model.canSaveRename
            }, for: .editingChanged)
        present(alert)
    }

    static func failureAlert(_ failure: ChatMenuModel.Failure) {
        let alert = UIAlertController(title: failure.title, message: failure.message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .cancel))
        present(alert)
    }

    private static func present(_ alert: UIAlertController) {
        guard let controller = topViewController() else { return }
        controller.present(alert, animated: true)
    }

    private static func topViewController() -> UIViewController? {
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
            ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        var controller = scene?.windows.first(where: \.isKeyWindow)?.rootViewController
            ?? scene?.windows.first?.rootViewController
        while let presented = controller?.presentedViewController {
            controller = presented
        }
        return controller
    }
}

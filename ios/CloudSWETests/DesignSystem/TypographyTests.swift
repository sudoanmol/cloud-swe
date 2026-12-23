import Foundation
import Testing
import UIKit

@testable import CloudSWE

/// The app's two type families are bundled, resolve through UIKit, and keep monospaced metrics.
@MainActor
@Suite struct TypographyTests {
    @Test func everyFaceATokenNamesResolves() {
        for face in DSType.Face.allCases {
            let family = face.rawValue.hasPrefix("Allo") ? "Allo" : "OpenMono"
            #expect(UIFont(name: face.rawValue, size: 17)?.familyName == family, "\(face)")
        }
    }

    /// Only the files a token uses ship: no JetBrains Mono, Instrument Serif or a spare weight left behind.
    @Test func bundlesOnlyTheFontsTheTokensUse() {
        let shipped = Set(
            ["ttf", "otf"].flatMap { Bundle.main.paths(forResourcesOfType: $0, inDirectory: nil) }
                .map { URL(fileURLWithPath: $0).lastPathComponent })
        #expect(shipped == Set(DesignSystem.fontFiles))
        #expect(Set(DSType.Face.allCases.map(\.rawValue))
            == Set(shipped.map { URL(fileURLWithPath: $0).deletingPathExtension().lastPathComponent }))
    }

    @Test func theMeasurementBridgeIsOpenMonoAndMonospaced() {
        let font = DSType.uiFont(.monoRegular, size: 13, scaledFor: .footnote)
        #expect(font.familyName == "OpenMono")
        let width = { (text: String) in (text as NSString).size(withAttributes: [.font: font]).width }
        #expect(abs(width("M") - width("i")) < 0.01)
    }
}

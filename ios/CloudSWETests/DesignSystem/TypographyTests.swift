import Foundation
import Testing
import UIKit

@testable import CloudSWE

/// The app's two type families are bundled, resolve through UIKit, and keep monospaced metrics.
@MainActor
@Suite struct TypographyTests {
    init() {
        DesignSystem.registerFonts()
    }

    @Test func everyFaceATokenNamesResolves() {
        for weight in DSType.AlloWeight.allCases {
            #expect(UIFont(name: weight.postScriptName, size: 17)?.familyName == "Allo", "\(weight.postScriptName)")
        }
        for weight in DSType.MonoWeight.allCases {
            #expect(UIFont(name: weight.postScriptName, size: 13)?.familyName == "OpenMono", "\(weight.postScriptName)")
        }
    }

    /// Only the files a token uses ship: no JetBrains Mono, Instrument Serif or a spare weight left behind.
    @Test func bundlesOnlyTheFontsTheTokensUse() {
        let shipped = Set(
            ["ttf", "otf"].flatMap { Bundle.main.paths(forResourcesOfType: $0, inDirectory: nil) }
                .map { URL(fileURLWithPath: $0).lastPathComponent })
        let listed = Set(DesignSystem.bundledFontFiles.map { "\($0.name).\($0.ext)" })
        #expect(shipped == listed)
        #expect(Set(DSType.AlloWeight.allCases.map(\.postScriptName) + DSType.MonoWeight.allCases.map(\.postScriptName))
            == Set(DesignSystem.bundledFontFiles.map(\.name)))
    }

    @Test func theMeasurementBridgeIsOpenMonoAndMonospaced() {
        let font = DSType.scaledMonoUIFont(baseSize: 13)
        #expect(font.familyName == "OpenMono")
        let width = { (text: String) in (text as NSString).size(withAttributes: [.font: font]).width }
        #expect(abs(width("M") - width("i")) < 0.01)
    }
}

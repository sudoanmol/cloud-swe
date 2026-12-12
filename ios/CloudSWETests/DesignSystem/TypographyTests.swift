import Foundation
import SwiftUI
import Testing
import UIKit

@testable import CloudSWE

/// The app's two type families are bundled, resolve, and behave under SwiftUI's weight, monospacing and Dynamic Type
/// modifiers the way the tokens and the Markdown renderer rely on.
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

    @Test func tokensDrawInAlloNotTheSystemFont() throws {
        let token = try png(Text(Self.sample).font(DSType.rowTitle))
        #expect(token == (try png(Text(Self.sample).font(.custom("Allo-Regular", fixedSize: 17)))))
        #expect(token != (try png(Text(Self.sample).font(.system(size: 17)))))
    }

    /// Markdown's bold and headings ask for a weight on the body font; it must land on Allo's own face.
    @Test(arguments: [(Font.Weight.medium, "Allo-Medium"), (.semibold, "Allo-SemiBold"), (.bold, "Allo-Bold")])
    func aWeightOnAlloPicksAlloFace(weight: Font.Weight, face: String) throws {
        let asked = try png(Text(Self.sample).font(DSType.rowTitle).fontWeight(weight))
        #expect(asked == (try png(Text(Self.sample).font(.custom(face, fixedSize: 17)))))
        #expect(asked != (try png(Text(Self.sample).font(DSType.rowTitle))))
    }

    /// Markdown code blocks keep Textual's `.monospaced()`; OpenMono must stay OpenMono under it.
    @Test func openMonoSurvivesMonospaced() throws {
        let plain = try png(Text(Self.code).font(DSType.monoBody))
        #expect(plain == (try png(Text(Self.code).font(DSType.monoBody).monospaced())))
        #expect(plain != (try png(Text(Self.code).font(.system(size: 14, design: .monospaced)))))
    }

    /// Body sizes more than double at AX3; the large-title style grows least (34pt to about 50pt).
    @Test(arguments: [("body", DSType.body), ("caption", DSType.caption), ("monoBody", DSType.monoBody),
                      ("screenTitle", DSType.screenTitle)])
    func tokensFollowDynamicType(name: String, font: Font) throws {
        let regular = try size(Text(Self.sample).font(font), .large)
        let larger = try size(Text(Self.sample).font(font), .accessibility3)
        #expect(larger.height > regular.height * 1.3, "\(name)")
    }

    @Test func theMeasurementBridgeIsOpenMonoAndMonospaced() {
        let font = DSType.scaledMonoUIFont(baseSize: 12)
        #expect(font.familyName == "OpenMono")
        let width = { (text: String) in (text as NSString).size(withAttributes: [.font: font]).width }
        #expect(abs(width("M") - width("i")) < 0.01)
    }

    @Test func tabularDigitsKeepAlloCountsSteady() throws {
        let ones = try size(Text("111").font(DSType.footnote).monospacedDigit(), .large)
        let eights = try size(Text("888").font(DSType.footnote).monospacedDigit(), .large)
        #expect(abs(ones.width - eights.width) < 0.5)
    }

    // MARK: - Helpers

    private static let sample = "Hamburgefonstiv 0123"
    private static let code = "let x = foo(1)"

    private func png(_ text: some View) throws -> Data {
        let renderer = ImageRenderer(content: text.foregroundStyle(.black).padding(2))
        renderer.scale = 2
        return try #require(renderer.uiImage?.pngData())
    }

    private func size(_ text: some View, _ typeSize: DynamicTypeSize) throws -> CGSize {
        let renderer = ImageRenderer(content: text.environment(\.dynamicTypeSize, typeSize).fixedSize())
        return try #require(renderer.uiImage?.size)
    }
}

import Foundation
import Testing

struct FixturesTests {
    @Test func findsTheServerSamples() throws {
        let names = try Fixtures.names
        #expect(names.contains("Session.json"))
        #expect(try !Fixtures.data("Session.json").isEmpty)
    }
}

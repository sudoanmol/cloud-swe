#if DEBUG
/// The changes the board's artboards show, for the gallery.
enum ChangesSamples {
    static var secondRepo: Repo { Sample.repo(url: "https://github.com/sudoanmol/bubbles", base: false) }

    static func changes(
        files: [FileChange], totals: Changes.Totals? = nil, truncated: Bool = false
    ) -> Changes {
        let sample = Sample.changes(files: files, truncated: truncated)
        return Changes(
            repo: sample.repo, scope: sample.scope, base: sample.base, head: sample.head, files: files,
            totals: totals ?? sample.totals, truncated: truncated)
    }

    /// 18: three files, the counts the board shows.
    static var board: Changes {
        changes(files: [
            Sample.fileChange(patch: CodeViewerSamples.proxyPatch),
            Sample.fileChange(
                CodeViewerSamples.testPath, status: .added, added: 44, removed: 0, patch: CodeViewerSamples.testPatch),
            Sample.fileChange(CodeViewerSamples.docsPath, added: 4, removed: 6, patch: CodeViewerSamples.docsPatch),
        ])
    }

    /// 18d: more files than the server lists, one patch left out and a binary file.
    static var cutShort: Changes {
        changes(
            files: [
                Sample.fileChange(patch: CodeViewerSamples.proxyPatch),
                Sample.fileChange(CodeViewerSamples.testPath, status: .added, added: 44, removed: 0, patch: nil),
                Sample.fileChange("docs/architecture.png", status: .added, added: nil, removed: nil, patch: nil),
            ],
            totals: .init(files: 1_000, added: 24_310, removed: 9_877), truncated: true)
    }

    /// Many files with their diffs, the last patches cut.
    static func long(files count: Int) -> Changes {
        changes(
            files: (1...count).map { number in
                let path = "server/src/git/proxy-\(number).ts"
                return Sample.fileChange(
                    path, patch: CodeViewerSamples.proxyPatch.replacing(CodeViewerSamples.proxyPath, with: path))
            },
            truncated: true)
    }
}
#endif

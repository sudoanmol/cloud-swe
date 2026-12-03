import Foundation

/// The language the code viewer highlights a file in, picked from its name. `id` is the grammar's name in the web
/// bundle (`ios/web/src/languages.ts`); `name` is what a person calls it, for a line such as "214 lines · TypeScript".
nonisolated struct CodeLanguage: Hashable, Sendable {
    let id: String
    let name: String

    /// The language for a path such as `server/src/index.ts`, or nil for plain text.
    static func forPath(_ path: String) -> CodeLanguage? {
        let file = path.split(separator: "/").last.map(String.init) ?? path
        let lowercased = file.lowercased()
        if let language = byFileName[lowercased] { return language }
        if lowercased.hasPrefix("dockerfile") { return .dockerfile }
        guard let dot = lowercased.lastIndex(of: "."), dot != lowercased.startIndex else { return nil }
        return byExtension[String(lowercased[lowercased.index(after: dot)...])]
    }

    /// Every grammar this map can pick. A test checks each is in the bundle.
    static var all: Set<CodeLanguage> { Set(byExtension.values).union(byFileName.values) }

    private static let dockerfile = CodeLanguage(id: "dockerfile", name: "Dockerfile")

    private static let byFileName: [String: CodeLanguage] = [
        "dockerfile": dockerfile,
        "containerfile": dockerfile,
        "makefile": CodeLanguage(id: "make", name: "Makefile"),
        "gnumakefile": CodeLanguage(id: "make", name: "Makefile"),
        "gemfile": CodeLanguage(id: "ruby", name: "Ruby"),
        "rakefile": CodeLanguage(id: "ruby", name: "Ruby"),
        "podfile": CodeLanguage(id: "ruby", name: "Ruby"),
        ".bashrc": CodeLanguage(id: "shellscript", name: "Shell"),
        ".zshrc": CodeLanguage(id: "shellscript", name: "Shell"),
        ".profile": CodeLanguage(id: "shellscript", name: "Shell"),
        ".editorconfig": CodeLanguage(id: "ini", name: "EditorConfig"),
        ".env": CodeLanguage(id: "ini", name: "Environment"),
    ]

    private static let byExtension: [String: CodeLanguage] = {
        let groups: [(id: String, name: String, extensions: [String])] = [
            ("typescript", "TypeScript", ["ts", "mts", "cts"]),
            ("tsx", "TSX", ["tsx"]),
            ("javascript", "JavaScript", ["js", "mjs", "cjs"]),
            ("jsx", "JSX", ["jsx"]),
            ("json", "JSON", ["json", "webmanifest"]),
            ("jsonc", "JSON with comments", ["jsonc", "json5"]),
            ("markdown", "Markdown", ["md", "markdown", "mdx"]),
            ("css", "CSS", ["css"]),
            ("scss", "SCSS", ["scss", "sass"]),
            ("less", "Less", ["less"]),
            ("html", "HTML", ["html", "htm"]),
            ("xml", "XML", ["xml", "svg", "plist", "xib", "storyboard"]),
            ("vue", "Vue", ["vue"]),
            ("svelte", "Svelte", ["svelte"]),
            ("astro", "Astro", ["astro"]),
            ("python", "Python", ["py", "pyi"]),
            ("go", "Go", ["go"]),
            ("rust", "Rust", ["rs"]),
            ("swift", "Swift", ["swift"]),
            ("objective-c", "Objective-C", ["m", "mm"]),
            ("java", "Java", ["java"]),
            ("kotlin", "Kotlin", ["kt", "kts"]),
            ("scala", "Scala", ["scala", "sc"]),
            ("c", "C", ["c", "h"]),
            ("cpp", "C++", ["cc", "cpp", "cxx", "hh", "hpp", "hxx"]),
            ("csharp", "C#", ["cs"]),
            ("ruby", "Ruby", ["rb", "gemspec", "rake"]),
            ("php", "PHP", ["php"]),
            ("elixir", "Elixir", ["ex", "exs"]),
            ("haskell", "Haskell", ["hs"]),
            ("dart", "Dart", ["dart"]),
            ("lua", "Lua", ["lua"]),
            ("r", "R", ["r"]),
            ("zig", "Zig", ["zig"]),
            ("nix", "Nix", ["nix"]),
            ("shellscript", "Shell", ["sh", "bash", "zsh", "fish"]),
            ("powershell", "PowerShell", ["ps1", "psm1"]),
            ("bat", "Batch", ["bat", "cmd"]),
            ("sql", "SQL", ["sql"]),
            ("graphql", "GraphQL", ["graphql", "gql"]),
            ("prisma", "Prisma", ["prisma"]),
            ("proto", "Protocol Buffers", ["proto"]),
            ("yaml", "YAML", ["yaml", "yml"]),
            ("toml", "TOML", ["toml"]),
            ("ini", "INI", ["ini", "cfg", "conf", "properties"]),
            ("hcl", "HCL", ["hcl"]),
            ("terraform", "Terraform", ["tf", "tfvars"]),
            ("make", "Makefile", ["mk", "mak"]),
            ("diff", "Diff", ["diff", "patch"]),
        ]
        var map: [String: CodeLanguage] = [:]
        for group in groups {
            for ext in group.extensions { map[ext] = CodeLanguage(id: group.id, name: group.name) }
        }
        return map
    }()
}

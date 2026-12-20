import SwiftUI

/// Files: one folder of the session's sandbox, and a search over every file name in it. A folder pushes the next
/// folder and a file pushes the file view, through the `Navigator`. It is shown in the tab's `NavigationStack`.
///
/// A read wakes a sleeping sandbox and keeps it awake, which costs money, so the folder is read on open, on Refresh and
/// on pull to refresh only. `workspace` is the session's sandbox state as the app last heard it; while the first read is
/// on its way and the sandbox isn't running, the screen says it is waking it.
struct FilesScreen: View {
    let session: SessionID
    let workspace: Workspace.State?

    @Environment(Navigator.self) private var navigator
    @State private var model: FilesModel

    init(service: any CloudService, session: SessionID, path: String?, workspace: Workspace.State?, query: String = "") {
        self.session = session
        self.workspace = workspace
        _model = State(initialValue: FilesModel(service: service, session: session, path: path, text: query))
    }

    var body: some View {
        List {
            if model.isSearching {
                searchResults
            } else {
                folder
            }
        }
        .listStyle(.insetGrouped)
        .environment(\.defaultMinListRowHeight, 0)
        .listSectionSpacing(DSSpacing.md)
        .contentMargins(.horizontal, DSSpacing.dockMargin, for: .scrollContent)
        .contentMargins(.top, DSSpacing.sm, for: .scrollContent)
        .scrollContentBackground(.hidden)
        .background(DSColor.background)
        .overlay { state }
        .scrollDismissesKeyboard(.immediately)
        .searchable(
            text: $model.text, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search files")
        .autocorrectionDisabled()
        .textInputAutocapitalization(.never)
        .task(id: model.query) { await model.queryChanged() }
        .onAppear { CodeViewerPool.shared.prepare() }
        .task { await model.open() }
        .refreshable { await model.refresh() }
        .navigationTitle("Files")
        .navigationBarTitleDisplayMode(.inline)
    }

    // MARK: The folder

    @ViewBuilder private var folder: some View {
        if let listing = model.folder.value {
            Section {
                ForEach(listing.entries) { entry in
                    FileRow(entry: entry) { open(entry) }
                }
            } header: {
                FolderHeader(path: model.path, isLoading: model.folder.isLoading) {
                    Task { await model.folder.load() }
                }
            } footer: {
                if listing.truncated {
                    CutShortNote("Showing the first \(listing.entries.count.formatted()) items in this folder.")
                }
            }
            if let failure = model.folder.failure {
                FailureBanner(failure: failure)
            }
        }
    }

    // MARK: Search

    @ViewBuilder private var searchResults: some View {
        if let result = model.search?.value, !result.matches.isEmpty {
            Section {
                ForEach(result.matches) { entry in
                    FileRow(entry: entry, showsFolder: true) { open(entry) }
                }
            } footer: {
                if result.truncated {
                    CutShortNote("Showing the first \(result.matches.count.formatted()) matches.")
                }
            }
            if let failure = model.search?.failure {
                FailureBanner(failure: failure)
            }
        }
    }

    // MARK: States

    @ViewBuilder private var state: some View {
        if model.isSearching {
            searchState
        } else if let view = SandboxStateView(
            model.folder.phase(workspace: workspace), failureTitle: "Couldn't load this folder",
            missingTitle: "This folder isn't in the sandbox",
            retry: { Task { await model.folder.load() } })
        {
            view
        } else if model.folder.value?.entries.isEmpty == true {
            DSEmptyStateView(systemImage: "folder", title: "This folder is empty")
        }
    }

    @ViewBuilder private var searchState: some View {
        if let active = model.activeSearch {
            if let view = SandboxStateView(
                active.read.phase(workspace: workspace), failureTitle: "Search didn't work",
                missingTitle: "Search didn't work",
                retry: { Task { await active.read.load() } })
            {
                view
            } else if active.read.value?.matches.isEmpty == true {
                DSEmptyStateView(systemImage: "magnifyingglass", title: "No files match “\(active.query)”")
            }
        } else {
            SandboxStateView(kind: .loading(waking: false), failureTitle: "", retry: {})
        }
    }

    private func open(_ entry: FileEntry) {
        if entry.opensAsFolder {
            navigator.open(.files(session, path: entry.path))
        } else {
            navigator.open(.fileView(session, path: entry.path, line: nil))
        }
    }
}

/// "In the sandbox · cloud-swe/server" and the Refresh button, over the folder's card.
private struct FolderHeader: View {
    let path: String
    let isLoading: Bool
    let refresh: () -> Void

    var body: some View {
        HStack(spacing: DSSpacing.sm) {
            Group {
                if path.isEmpty {
                    Text("In the sandbox")
                } else {
                    Text("In the sandbox · \(Text(path).font(DSType.codeSmall))")
                }
            }
            .font(DSType.footnote)
            .foregroundStyle(DSColor.textSecondary)
            .lineLimit(3)
            .truncationMode(.middle)
            .frame(maxWidth: .infinity, alignment: .leading)

            Button("Refresh", action: refresh)
                .font(DSType.footnoteStrong)
                .foregroundStyle(DSColor.textSecondary)
                .frame(minHeight: DSSize.minTapTarget)
                .contentShape(Rectangle())
                .disabled(isLoading)
        }
        .textCase(nil)
        .padding(.horizontal, DSSpacing.sm)
        .listRowInsets(EdgeInsets())
    }
}

/// "Showing the first 1,000 items in this folder.", under a list the server cut short.
private struct CutShortNote: View {
    let text: String

    init(_ text: String) {
        self.text = text
    }

    var body: some View {
        Text(text)
            .font(DSType.footnote)
            .foregroundStyle(DSColor.textSecondary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.top, DSSpacing.sm)
    }
}

/// A refresh that failed while rows were showing: the rows stay, and this says why.
private struct FailureBanner: View {
    let failure: ServiceError

    var body: some View {
        DSBannerCard(failure.readMessage, style: .compact(systemImage: "exclamationmark.triangle"))
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
    }
}

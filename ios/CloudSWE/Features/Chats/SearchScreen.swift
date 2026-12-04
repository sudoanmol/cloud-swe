import SwiftUI

/// The Search tab (05): every chat, archived ones too, matched on title, repository or newest message. It is shown in
/// the tab's `NavigationStack`; in the app's search tab the system puts the field at the bottom. Whoever shows the
/// screen owns `model`, so the text outlives the screen.
struct SearchScreen: View {
    let store: SessionListStore
    let readState: ReadState
    let model: SearchModel

    @Environment(Navigator.self) private var navigator

    var body: some View {
        let phase = SearchPhase.of(query: model.query, held: store.searchResults, isSearching: store.isSearching)
        List {
            switch phase {
            case .prompt:
                EmptyListRow(systemImage: "magnifyingglass", title: "Search your chats")
            case .searching:
                ProgressView()
                    .accessibilityLabel("Searching")
                    .frame(maxWidth: .infinity)
                    .padding(.top, ChatsMetrics.emptyTop)
                    .chatListChrome()
            case .failed(let search, let error):
                ListFailureRow(title: "Search didn't work", error: error) { await search.results.refresh() }
            case .noResults(let query):
                EmptyListRow(systemImage: "magnifyingglass", title: "No chats match “\(query)”")
            case .results(let search):
                results(search)
            }
        }
        .listStyle(.insetGrouped)
        .environment(\.defaultMinListRowHeight, 0)
        .contentMargins(.horizontal, DSSpacing.screenMargin, for: .scrollContent)
        .contentMargins(.top, DSSpacing.sm, for: .scrollContent)
        .scrollContentBackground(.hidden)
        .background(DSColor.background)
        .scrollDismissesKeyboard(.immediately)
        .searchField(model)
        .task(id: model.query) { await model.queryChanged() }
        .refreshable { await store.searchResults?.results.refresh() }
        .navigationTitle("Search")
        .toolbarTitleDisplayMode(.large)
        .toolbar {
            ToolbarItem(placement: .largeTitle) {
                ChatsLargeTitle("Search")
            }
            if case .results(let search) = phase {
                ToolbarItem(placement: .largeSubtitle) {
                    SearchCount(search: search)
                }
            }
        }
    }

    @ViewBuilder private func results(_ search: SessionSearch) -> some View {
        let words = SearchText.words(search.query)
        Section {
            ForEach(search.results.rows) { result in
                SearchResultRow(content: SearchRowContent(result, words: words, now: store.now()), words: words) {
                    readState.markRead(result.session)
                    navigator.open(.chat(result.session.id))
                }
            }
        } header: {
            DSSectionHeader("Chats", alignment: .card)
                .listRowInsets(EdgeInsets())
        }
        NextPageRow(list: search.results)
    }
}

/// `4 chats match “retry”`, with a `+` while there are more pages.
private struct SearchCount: View {
    let search: SessionSearch

    var body: some View {
        let count = search.results.rows.count
        let more = search.results.hasMore
        let noun = count == 1 && !more ? "chat matches" : "chats match"
        Text("\(count)\(more ? "+" : "") \(noun) \(Text("“\(search.query)”").bold())")
            .font(DSType.subheadline)
            .foregroundStyle(DSColor.textSecondary)
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }
}

/// One result in the card: a status dot, the title and why it is there, with the searched words picked out.
struct SearchResultRow: View {
    let content: SearchRowContent
    let words: [String]
    let action: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.ms) {
                DSChatStatusColumn(tone: content.statusTone, showsHalo: content.isRunning)

                VStack(alignment: .leading, spacing: 2) {
                    Text(highlighted(content.title, font: nil))
                        .font(DSType.bodySemibold)
                        .foregroundStyle(DSColor.textPrimary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                    Text(highlighted(content.detail, font: DSType.caption.weight(.semibold)))
                        .font(DSType.caption)
                        .foregroundStyle(DSColor.textTertiary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 3)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
            }
            .padding(.vertical, DSSpacing.md)
            .padding(.horizontal, DSSpacing.md)
            .contentShape(Rectangle())
            .alignmentGuide(.listRowSeparatorTrailing) { $0[.trailing] }
        }
        .accessibilityLabel(content.accessibilityLabel)
        .listRowInsets(EdgeInsets())
        .listRowBackground(DSColor.surface)
        .listRowSeparatorTint(DSColor.surfaceSubtle)
    }

    private func highlighted(_ text: String, font: Font?) -> AttributedString {
        var styled = AttributedString(text)
        for match in SearchText.matches(of: words, in: text) {
            guard let range = Range(match, in: styled) else { continue }
            styled[range].foregroundColor = DSColor.accent
            if let font { styled[range].font = font }
        }
        return styled
    }
}

private extension View {
    func searchField(_ model: SearchModel) -> some View {
        @Bindable var model = model
        return searchable(text: $model.text, prompt: "Search chats")
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
    }
}

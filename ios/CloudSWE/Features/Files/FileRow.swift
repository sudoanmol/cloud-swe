import SwiftUI

/// One entry in a folder or in search results (19): a folder in the system font with a chevron, a file in mono, with
/// its icons lined up across both. A search result also shows the folder it is in.
struct FileRow: View {
    let entry: FileEntry
    var showsFolder = false
    let action: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .subheadline) private var chevronWidth: CGFloat = 12
    @ScaledMetric(relativeTo: .subheadline) private var iconWidth: CGFloat = 17

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.sm) {
                Image(systemName: "chevron.right")
                    .font(.system(.caption2, weight: .bold))
                    .foregroundStyle(DSColor.textTertiary)
                    .frame(width: chevronWidth)
                    .opacity(entry.opensAsFolder ? 1 : 0)

                Image(systemName: icon)
                    .font(.system(.subheadline))
                    .foregroundStyle(DSColor.textTertiary)
                    .frame(width: iconWidth)

                VStack(alignment: .leading, spacing: 1) {
                    Text(entry.name)
                        .font(entry.opensAsFolder ? DSType.subheadlineMedium : DSType.monoBody)
                        .foregroundStyle(DSColor.textPrimary)
                    if showsFolder, !entry.folderPath.isEmpty {
                        Text(entry.folderPath)
                            .font(DSType.monoLineNumber)
                            .foregroundStyle(DSColor.textSecondary)
                    }
                }
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 1)
                .truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, DSSpacing.ml)
            .padding(.vertical, showsFolder ? DSSpacing.xs : DSSpacing.xxs)
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(entry.kind.known == .other || entry.kind.known == nil)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(.isButton)
        .listRowInsets(EdgeInsets())
        .listRowBackground(DSColor.surface)
        .listRowSeparator(.hidden)
    }

    private var icon: String {
        switch entry.kind.known {
        case .directory: "folder"
        case .symlink: "link"
        case .file, .other, nil: "doc"
        }
    }

    private var accessibilityLabel: String {
        let kind =
            switch entry.kind.known {
            case .directory: "Folder"
            case .symlink: "Link"
            case .file, .other, nil: "File"
            }
        let folder = showsFolder && !entry.folderPath.isEmpty ? ", in \(entry.folderPath)" : ""
        return "\(kind), \(entry.name)\(folder)"
    }
}

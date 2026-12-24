import SwiftUI

/// Colors sampled from YouTube's dark queue sheet (docs/USERSCRIPTS.md §5 / 9to5Google
/// reference screenshots).
private enum QueuePalette {
    static let background = Color(red: 15 / 255, green: 15 / 255, blue: 15 / 255)
    static let card = Color(red: 33 / 255, green: 33 / 255, blue: 33 / 255)
    static let gold = Color(red: 1.0, green: 0.84, blue: 0.0)
    static let secondaryText = Color(red: 170 / 255, green: 170 / 255, blue: 170 / 255)
}

/// Bottom sheet listing the native queue, styled after YouTube Premium's Queue panel:
/// drag handle, "Queue • n/total" header with a close button, repeat/shuffle/clear row,
/// then the items (current item ringed in gold with a waveform badge instead of the
/// duration). Spec: docs/USERSCRIPTS.md §5, docs/TESTING.md §5.
struct QueuePanelView: View {
    @ObservedObject var queue: QueueStore
    /// The row was tapped.
    let onSelect: (QueueItem) -> Void
    /// "Play now" / "Replay" in the row's menu.
    let onPlay: (QueueItem) -> Void
    let onClear: () -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ZStack {
            QueuePalette.background.ignoresSafeArea()
            VStack(spacing: 0) {
                dragHandle
                header
                controls
                if queue.items.isEmpty {
                    emptyState
                } else {
                    list
                }
            }
        }
        .preferredColorScheme(.dark)
        .presentationDetents([.large])
        .presentationDragIndicator(.hidden)
        .presentationBackground(QueuePalette.background)
    }

    private var dragHandle: some View {
        Capsule()
            .fill(Color.white.opacity(0.35))
            .frame(width: 36, height: 4)
            .padding(.top, 8)
            .padding(.bottom, 10)
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text("Queue")
                .font(.title3.weight(.bold))
                .foregroundStyle(.white)
            Text("• \(queue.positionText)")
                .font(.title3)
                .foregroundStyle(QueuePalette.secondaryText)
            Spacer()
            Button {
                dismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 36, height: 36)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Close queue")
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 4)
    }

    private var controls: some View {
        HStack(spacing: 22) {
            Button {
                queue.repeatEnabled.toggle()
            } label: {
                Image(systemName: "repeat")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(queue.repeatEnabled ? Color.white : QueuePalette.secondaryText)
                    .frame(width: 36, height: 36)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(queue.repeatEnabled ? "Turn repeat off" : "Repeat queue")
            .accessibilityValue(queue.repeatEnabled ? "On" : "Off")

            Button {
                queue.shuffleEnabled.toggle()
            } label: {
                Image(systemName: "shuffle")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(queue.shuffleEnabled ? Color.white : QueuePalette.secondaryText)
                    .frame(width: 36, height: 36)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(queue.shuffleEnabled ? "Turn shuffle off" : "Shuffle queue")
            .accessibilityValue(queue.shuffleEnabled ? "On" : "Off")

            Spacer()

            Menu {
                Button(role: .destructive) {
                    onClear()
                } label: {
                    Label("Clear queue", systemImage: "trash")
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 36, height: 36)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Queue options")
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 4)
    }

    private var emptyState: some View {
        VStack(spacing: 8) {
            Spacer()
            Image(systemName: "text.badge.plus")
                .font(.system(size: 30))
                .foregroundStyle(QueuePalette.secondaryText)
            Text("Your queue is empty")
                .font(.headline)
                .foregroundStyle(.white)
            Text("Tap ⋮ on any video and choose “Play next in queue” or “Play last in queue”.")
                .font(.subheadline)
                .foregroundStyle(QueuePalette.secondaryText)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var list: some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                ForEach(queue.items) { item in
                    QueueRowView(
                        item: item,
                        isCurrent: item.id == queue.currentItemID,
                        canRemove: item.id != queue.currentItemID,
                        onSelect: { onSelect(item) },
                        onPlay: { onPlay(item) },
                        onRemove: { queue.remove(itemID: item.id) }
                    )
                    .dropDestination(for: String.self) { dropped, _ in
                        handleDrop(dropped, onto: item)
                    }
                    Divider()
                        .overlay(Color.white.opacity(0.08))
                        .padding(.leading, 16)
                }
            }
            .padding(.bottom, 24)
        }
        .scrollIndicators(.hidden)
    }

    private func handleDrop(_ dropped: [String], onto target: QueueItem) -> Bool {
        guard let first = dropped.first, let sourceID = UUID(uuidString: first) else { return false }
        guard sourceID != target.id else { return false }
        queue.move(itemID: sourceID, onto: target.id)
        return true
    }
}

/// One row of the queue sheet.
private struct QueueRowView: View {
    let item: QueueItem
    let isCurrent: Bool
    let canRemove: Bool
    let onSelect: () -> Void
    let onPlay: () -> Void
    let onRemove: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "line.3.horizontal")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(Color.white.opacity(0.55))
                .frame(width: 24, height: 44)
                .contentShape(Rectangle())
                .draggable(item.id.uuidString)
                .accessibilityLabel("Reorder \(item.title)")

            thumbnail
                .frame(width: 120, height: 68)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))

            VStack(alignment: .leading, spacing: 3) {
                Text(item.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.white)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                if let channel = item.channel, !channel.isEmpty {
                    Text(channel)
                        .font(.caption)
                        .foregroundStyle(QueuePalette.secondaryText)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Menu {
                Button {
                    onPlay()
                } label: {
                    Label(isCurrent ? "Replay" : "Play now", systemImage: "play.fill")
                }
                if canRemove {
                    Button(role: .destructive) {
                        onRemove()
                    } label: {
                        Label("Remove from queue", systemImage: "minus.circle")
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(.white)
                    .rotationEffect(.degrees(90))
                    .frame(width: 28, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Options for \(item.title)")
            .accessibilityIdentifier("queue-row-menu-\(item.videoId)")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(isCurrent ? QueuePalette.card.opacity(0.6) : Color.clear)
        .contentShape(Rectangle())
        .onTapGesture { onSelect() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("queue-row-\(item.videoId)")
    }

    private var thumbnail: some View {
        ZStack(alignment: .bottomTrailing) {
            AsyncImage(url: item.displayThumbnailURL) { phase in
                switch phase {
                case let .success(image):
                    image.resizable().scaledToFill()
                case .failure:
                    placeholder
                default:
                    placeholder
                }
            }
            .frame(width: 120, height: 68)

            if isCurrent {
                Image(systemName: "waveform")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(.black)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(QueuePalette.gold, in: RoundedRectangle(cornerRadius: 3, style: .continuous))
                    .padding(4)
            } else if let durationText = item.durationText {
                Text(durationText)
                    .font(.system(size: 11, weight: .semibold).monospacedDigit())
                    .foregroundStyle(.white)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 2)
                    .background(Color.black.opacity(0.82), in: RoundedRectangle(cornerRadius: 3, style: .continuous))
                    .padding(4)
            }
        }
        .overlay {
            if isCurrent {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(QueuePalette.gold, lineWidth: 3)
            }
        }
    }

    private var placeholder: some View {
        ZStack {
            QueuePalette.card
            Image(systemName: "play.rectangle.fill")
                .font(.system(size: 22))
                .foregroundStyle(Color.white.opacity(0.35))
        }
    }
}

/// Compact capsule that floats above YouTube's tab bar whenever the queue has items and the
/// queue sheet is closed. Mirrors YouTube Premium's "Queue • n/total" indicator.
struct QueuePillView: View {
    @ObservedObject var queue: QueueStore
    let isPresented: Bool
    let onTap: () -> Void

    var body: some View {
        if queue.isActive && !isPresented {
            Button(action: onTap) {
                HStack(spacing: 6) {
                    Image(systemName: "text.badge.plus")
                        .font(.system(size: 13, weight: .semibold))
                    Text("Queue • \(queue.positionText)")
                        .font(.footnote.weight(.semibold).monospacedDigit())
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(.ultraThinMaterial, in: Capsule())
                .overlay(Capsule().stroke(Color.white.opacity(0.12), lineWidth: 0.5))
                .shadow(color: .black.opacity(0.45), radius: 6, y: 2)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open queue, \(queue.positionText)")
            .accessibilityIdentifier("queue-pill")
            .padding(.bottom, 12)
            .transition(.opacity.combined(with: .scale(scale: 0.9)))
        }
    }
}

#Preview("Queue panel") {
    QueuePanelView(
        queue: {
            let store = QueueStore(fileURL: URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("queue-preview.json"))
            store.add(QueueVideo(videoId: "dQw4w9WgXcQ", title: "A really long preview title that wraps onto a second line", channel: "Preview Channel", duration: 213), placement: .last, nowPlaying: nil)
            store.add(QueueVideo(videoId: "AAAAAAAAAAA", title: "Up next item", channel: "Another Channel", duration: 605), placement: .last, nowPlaying: nil)
            return store
        }(),
        onSelect: { _ in },
        onPlay: { _ in },
        onClear: {}
    )
}

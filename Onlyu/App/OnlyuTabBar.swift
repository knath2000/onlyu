import SwiftUI

/// The four destinations in YouTube's mobile bottom pivot bar.
enum OnlyuTab: String, CaseIterable, Identifiable {
    case home
    case shorts
    case subscriptions
    case you

    var id: String { rawValue }

    var title: String {
        switch self {
        case .home: return "Home"
        case .shorts: return "Shorts"
        case .subscriptions: return "Subscriptions"
        case .you: return "You"
        }
    }

    /// Outlined icon used while the tab is not selected.
    var outlineAsset: String? {
        switch self {
        case .home: return "TabHomeOutline"
        case .shorts: return "TabShortsOutline"
        case .subscriptions: return "TabSubsOutline"
        case .you: return nil
        }
    }

    /// Filled icon used while the tab is selected (matches YouTube's active state).
    var filledAsset: String? {
        switch self {
        case .home: return "TabHomeFilled"
        case .shorts: return "TabShortsFilled"
        case .subscriptions: return "TabSubsFilled"
        case .you: return nil
        }
    }
}

/// Native pinned bottom bar replicating YouTube's mobile pivot bar (Home / Shorts /
/// Subscriptions / You) across both web views. The layout, exact YouTube icon paths
/// (bundled as vector assets), dark frosted palette, avatar and label typography mirror
/// YouTube's own bar. Taps are forwarded to `BrowserModel.selectTab`.
struct OnlyuTabBar: View {
    let activeTab: OnlyuTab
    let avatarURL: URL?
    let onSelect: (OnlyuTab) -> Void

    // YouTube's pivot bar content measures ~56pt tall on device (48px CSS bar plus the
    // item overflow); together with the bottom safe area this matches its 90–91pt total.
    private static let contentHeight: CGFloat = 56
    private static let iconSize: CGFloat = 24
    private static let labelColor = Color(red: 0.945, green: 0.945, blue: 0.945) // #F1F1F1

    var body: some View {
        HStack(spacing: 0) {
            ForEach(OnlyuTab.allCases) { tab in
                Button {
                    onSelect(tab)
                } label: {
                    VStack(spacing: 2) {
                        tabIcon(for: tab)
                            .frame(width: Self.iconSize, height: Self.iconSize)
                        Text(tab.title)
                            .font(.system(size: 11, weight: .regular))
                            .foregroundStyle(Self.labelColor)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: Self.contentHeight)
                    .contentShape(Rectangle())
                }
                .buttonStyle(TabBarButtonStyle())
                .accessibilityLabel(tab.title)
                .accessibilityAddTraits(activeTab == tab ? .isSelected : [])
            }
        }
        .frame(height: Self.contentHeight)
        .background {
            TabBarBackground()
                .ignoresSafeArea(edges: .bottom)
        }
    }

    @ViewBuilder
    private func tabIcon(for tab: OnlyuTab) -> some View {
        if tab == .you {
            youAvatar
        } else {
            let asset = activeTab == tab ? tab.filledAsset : tab.outlineAsset
            if let asset {
                Image(asset)
                    .renderingMode(.template)
                    .resizable()
                    .scaledToFit()
                    .foregroundStyle(Self.labelColor)
            } else {
                Color.clear
            }
        }
    }

    /// Signed-in avatar from the browse view's `.pivot-you img`; falls back to a pink
    /// initial-style circle matching YouTube's default You tab.
    @ViewBuilder
    private var youAvatar: some View {
        if let avatarURL {
            AsyncImage(url: avatarURL) { phase in
                switch phase {
                case let .success(image):
                    image
                        .resizable()
                        .scaledToFill()
                default:
                    youAvatarFallback
                }
            }
            .frame(width: Self.iconSize, height: Self.iconSize)
            .clipShape(Circle())
        } else {
            youAvatarFallback
                .frame(width: Self.iconSize, height: Self.iconSize)
        }
    }

    private var youAvatarFallback: some View {
        ZStack {
            Circle()
                .fill(
                    LinearGradient(
                        colors: [
                            Color(red: 0.94, green: 0.21, blue: 0.43),
                            Color(red: 0.84, green: 0.13, blue: 0.38)
                        ],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
            Image(systemName: "person.fill")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.white)
        }
    }
}

private struct TabBarButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.62 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// Dark frosted-glass bar background: blue-charcoal vertical gradient, a faint cool glow
/// toward the bottom centre, and a subtle top hairline (mirrors YouTube's `.frosted-glass`
/// bottom bar in the dark theme).
private struct TabBarBackground: View {
    var body: some View {
        ZStack(alignment: .top) {
            // Sampled from YouTube's dark pivot bar: darkest at the top edge, lifting toward
            // cool navy-blue at the bottom (the frosted glass picks up the page behind it).
            LinearGradient(
                stops: [
                    .init(color: Color(red: 0.059, green: 0.078, blue: 0.102), location: 0.0),  // #0F141A
                    .init(color: Color(red: 0.076, green: 0.096, blue: 0.139), location: 0.5),  // #131823
                    .init(color: Color(red: 0.094, green: 0.125, blue: 0.188), location: 1.0)   // #182030
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            // Subtle warm/blur glow at the bottom centre (visible in the screenshot behind You).
            RadialGradient(
                colors: [
                    Color(red: 0.32, green: 0.18, blue: 0.24).opacity(0.22),
                    Color.clear
                ],
                center: UnitPoint(x: 0.5, y: 1.05),
                startRadius: 0,
                endRadius: 170
            )
            Rectangle()
                .fill(Color(red: 0.20, green: 0.208, blue: 0.22)) // #333538 hairline
                .frame(height: 0.75)
        }
        .clipped()
    }
}

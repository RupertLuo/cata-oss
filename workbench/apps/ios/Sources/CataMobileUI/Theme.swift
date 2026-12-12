import SwiftUI

enum CataTheme {
    static let ink = Color.primary
    static let muted = Color.secondary
    static let green = Color(light: 0x336E57, dark: 0x83B89F)
    static let canvas = Color(light: 0xFFFFFF, dark: 0x171717)
    static let surface = Color(light: 0xF5F5F2, dark: 0x252525)
    static let line = Color.primary.opacity(0.09)
}

struct TouchButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(!enabled ? 0.35 : (configuration.isPressed ? 0.65 : 1))
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.98 : 1)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: configuration.isPressed)
    }
}

extension View {
    @ViewBuilder func inlineMobileTitle() -> some View {
        #if os(iOS)
        self.navigationBarTitleDisplayMode(.inline)
        #else
        self
        #endif
    }
}

struct LibrarySearch: View {
    let placeholder: String
    @Binding var text: String
    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField(placeholder, text: $text).textFieldStyle(.plain).font(.body)
                #if os(iOS)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                #endif
                .accessibilityLabel(placeholder)
            if !text.isEmpty {
                Button { text = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary).frame(width: 44, height: 44) }
                    .buttonStyle(.plain).accessibilityLabel("清除搜索")
            }
        }.padding(.leading, 14).padding(.trailing, text.isEmpty ? 14 : 0)
            .frame(minHeight: 48).background(CataTheme.surface, in: RoundedRectangle(cornerRadius: 14))
    }
}

extension Color {
    init(light: UInt32, dark: UInt32) {
        func rgb(_ value: UInt32) -> (Double, Double, Double) {
            (Double((value >> 16) & 255) / 255, Double((value >> 8) & 255) / 255, Double(value & 255) / 255)
        }
        #if os(iOS)
        self.init(uiColor: UIColor { traits in
            let (r, g, b) = rgb(traits.userInterfaceStyle == .dark ? dark : light)
            return UIColor(red: r, green: g, blue: b, alpha: 1)
        })
        #else
        self.init(nsColor: NSColor(name: nil) { appearance in
            let (r, g, b) = rgb(appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light)
            return NSColor(red: r, green: g, blue: b, alpha: 1)
        })
        #endif
    }
}

struct CataMark: View {
    var size: CGFloat = 46
    var body: some View {
        // The paths are the existing desktop catalyst-mark.svg, rendered natively.
        Canvas { context, bounds in
            let scale = bounds.width / 100
            context.scaleBy(x: scale, y: scale)
            func polygon(_ points: [CGPoint]) -> Path {
                Path { path in
                    path.move(to: points[0])
                    for point in points.dropFirst() { path.addLine(to: point) }
                    path.closeSubpath()
                }
            }
            let rows: [([CGPoint], [Color])] = [
                ([.init(x: 23, y: 24), .init(x: 77, y: 24), .init(x: 73, y: 38), .init(x: 19, y: 38)], [Color(white: 0.96), Color(white: 0.67)]),
                ([.init(x: 18, y: 43), .init(x: 82, y: 43), .init(x: 78, y: 57), .init(x: 22, y: 57)], [Color(white: 0.87), Color(white: 0.47)]),
                ([.init(x: 22, y: 62), .init(x: 78, y: 62), .init(x: 74, y: 76), .init(x: 18, y: 76)], [Color(white: 0.73), Color(white: 0.27)]),
            ]
            for (points, colors) in rows {
                context.fill(polygon(points), with: .linearGradient(Gradient(colors: colors), startPoint: points[0], endPoint: points[2]))
            }
            let letter: [CGPoint] = [(65,31),(50,31),(40,36),(32,50),(40,64),(50,69),(65,69),(65,61),(53,61),(47,58),(43,50),(47,42),(53,39),(65,39)].map { CGPoint(x: $0.0, y: $0.1) }
            context.fill(polygon(letter), with: .color(Color(red: 0.07, green: 0.09, blue: 0.12)))
        }.frame(width: size, height: size).background(.white, in: RoundedRectangle(cornerRadius: size * 0.25)).accessibilityHidden(true)
    }
}

struct EmptyState: View {
    let symbol: String
    let title: String
    let detail: String
    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: symbol).font(.system(size: 32, weight: .light)).foregroundStyle(.secondary)
            Text(title).font(.title3.weight(.semibold))
            Text(detail).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
        }.padding(32).frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

struct FileRow: View {
    let file: CataMobileCore.MobileFile
    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: file.symbol).font(.title3).foregroundStyle(CataTheme.green)
                .frame(width: 44, height: 48).background(CataTheme.surface, in: RoundedRectangle(cornerRadius: 12))
            VStack(alignment: .leading, spacing: 5) {
                Text(file.name).font(.subheadline.weight(.medium)).lineLimit(1)
                Text("\(file.sizeLabel) · \(file.createdAt.formatted(.dateTime.month().day()))")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 4)
            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
        }.padding(.vertical, 8).contentShape(Rectangle())
    }
}

import CataMobileCore

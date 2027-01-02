import AppKit
import SwiftUI

@MainActor final class Monitor: ObservableObject {
    @Published var rows: [LinkSample] = []
    @Published var updated: Date?
    @Published var busy = false
    @Published var error: String?
    var history: [String: [LinkSample]] = [:]

    func refresh() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let next = try await Probe.scan()
            for row in next {
                history[row.id] = Array(((history[row.id] ?? []) + [row]).suffix(8))
            }
            rows = next
            updated = Date()
            error = nil
        } catch {
            rows = []
            self.error = error.localizedDescription
        }
    }
}

private let iris = Color(red: 0.72, green: 0.72, blue: 0.98)
private let subdued = Color(red: 0.62, green: 0.63, blue: 0.70)

private struct Glyph: View {
    let kind: String

    var body: some View {
        Canvas { context, size in
            context.scaleBy(x: size.width / 24, y: size.height / 24)
            func line(_ path: Path) {
                context.stroke(path, with: .foreground,
                    style: StrokeStyle(lineWidth: 1.55, lineCap: .round, lineJoin: .round))
            }
            func segment(_ x: CGFloat, _ y: CGFloat, _ u: CGFloat, _ v: CGFloat) {
                var p = Path()
                p.move(to: CGPoint(x: x, y: y))
                p.addLine(to: CGPoint(x: u, y: v))
                line(p)
            }
            func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ radius: CGFloat) {
                line(Path(roundedRect: CGRect(x: x, y: y, width: w, height: h), cornerRadius: radius))
            }
            func dot(_ x: CGFloat, _ y: CGFloat, _ radius: CGFloat = 1) {
                context.fill(Path(ellipseIn: CGRect(x: x-radius, y: y-radius, width: radius*2, height: radius*2)),
                             with: .foreground)
            }
            switch kind {
            case "orbit":
                context.translateBy(x: 12, y: 12)
                context.rotate(by: .degrees(-37))
                line(Path(ellipseIn: CGRect(x: -8, y: -8, width: 16, height: 16)))
                line(Path(ellipseIn: CGRect(x: -12, y: -3.7, width: 24, height: 7.4)))
                dot(0, -8, 2.2)
            case "mini":
                rect(3, 3, 18, 18, 5)
                dot(12, 12, 2.3)
                dot(17, 17, 0.9)
            case "studio":
                rect(2, 5, 20, 13, 3)
                segment(5, 20, 19, 20)
                segment(5, 13, 7, 13)
                segment(10, 13, 12, 13)
                dot(18, 13)
            case "nas":
                rect(3, 3, 18, 18, 3)
                for x: CGFloat in [7, 12, 17] {
                    segment(x, 7, x, 13)
                    dot(x, 17)
                }
            case "laptop":
                rect(4, 4, 16, 13, 2)
                segment(2, 19, 22, 19)
            case "brain":
                rect(5, 5, 14, 14, 3)
                rect(9, 9, 6, 6, 1)
                for a: CGFloat in [9, 15] {
                    segment(a, 2, a, 5)
                    segment(a, 19, a, 22)
                    segment(2, a, 5, a)
                    segment(19, a, 22, a)
                }
            case "relay":
                segment(3, 8, 20, 8)
                segment(16, 4, 20, 8)
                segment(16, 12, 20, 8)
                segment(4, 16, 21, 16)
                segment(4, 16, 8, 12)
                segment(4, 16, 8, 20)
            default:
                for y: CGFloat in [3, 14] {
                    rect(2, y, 20, 7, 2)
                    dot(6, y+3.5)
                    segment(15, y+3.5, 18, y+3.5)
                }
            }
        }
    }
}

struct DeviceRow: View {
    let row: LinkSample
    let history: [LinkSample]
    @State private var hover = false
    private var tint: Color {
        if row.isFailure { return Color(red: 1, green: 0.53, blue: 0.54) }
        if row.ms == nil { return subdued }
        if row.isRelay { return Color(red: 0.98, green: 0.74, blue: 0.44) }
        return Color(red: 0.46, green: 0.85, blue: 0.74)
    }
    var body: some View {
        Button {
            if let url = row.url { NSWorkspace.shared.open(url) }
        } label: {
            HStack(spacing: 0) {
                Glyph(kind: row.icon ?? "server")
                    .frame(width: 20, height: 20).foregroundStyle(hover ? iris : subdued)
                    .padding(.trailing, 12)
                Text(row.name).font(.system(size: 13, weight: .medium))
                    .frame(width: 122, alignment: .leading)
                Circle().fill(tint).frame(width: 6, height: 6).padding(.trailing, 7)
                Text(row.pathLabel).font(.system(size: 12)).foregroundStyle(tint)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let value = row.ms {
                    Text("\(value)").font(.system(size: 14, weight: .medium)).monospacedDigit()
                    Text("ms").font(.system(size: 11)).foregroundStyle(subdued).padding(.leading, 4)
                } else {
                    Text("—").foregroundStyle(subdued)
                }
                if row.url != nil {
                    Image(systemName: "arrow.up.right").font(.system(size: 10, weight: .medium))
                        .foregroundStyle(iris).opacity(hover ? 1 : 0.45)
                        .frame(width: 19, alignment: .trailing)
                } else { Color.clear.frame(width: 19, height: 1) }
            }
            .lineLimit(1).minimumScaleFactor(0.8)
            .padding(.horizontal, 10).frame(height: 43)
            .background(iris.opacity(hover && row.url != nil ? 0.10 : 0), in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).onHover { hover = $0 }
        .help(([row.url?.absoluteString ?? row.name] + history.map {
            $0.pathLabel + ($0.ms.map { " \($0) ms" } ?? "")
        }).joined(separator: "\n"))
    }
}

struct LinkPanel: View {
    @ObservedObject var monitor: Monitor
    private var peers: [LinkSample] { monitor.rows.filter { !$0.isLocal } }
    private var groups: [String] {
        peers.map(\.group).reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                Glyph(kind: "orbit").frame(width: 34, height: 34).foregroundStyle(iris)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Orbit").font(.system(size: 20, weight: .semibold, design: .rounded))
                    Text(monitor.rows.first(where: { $0.isLocal })?.name ?? "This Mac")
                        .font(.system(size: 12)).foregroundStyle(subdued)
                }
                Spacer()
                if let date = monitor.updated {
                    Text(date.formatted(date: .omitted, time: .standard))
                        .monospacedDigit().font(.caption).foregroundStyle(subdued)
                }
                Button { Task { await monitor.refresh() } } label: {
                    Image(systemName: monitor.busy ? "ellipsis" : "arrow.clockwise")
                        .font(.system(size: 14, weight: .medium)).foregroundStyle(iris)
                        .frame(width: 30, height: 30).background(iris.opacity(0.10), in: Circle())
                }.buttonStyle(.plain).disabled(monitor.busy).help("Refresh paths").accessibilityLabel("Refresh paths")
            }.padding(.horizontal, 21).frame(height: 78)
            Divider()
            if let error = monitor.error {
                Text(error).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true).padding(22)
            } else if peers.isEmpty {
                Text(monitor.busy ? "Checking paths…" : "No devices").foregroundStyle(subdued).padding(22)
            }
            ForEach(groups, id: \.self) { group in
                HStack(spacing: 12) {
                    Text(group).tracking(1.5).font(.system(size: 10, weight: .semibold)).foregroundStyle(iris)
                    Rectangle().fill(.white.opacity(0.08)).frame(height: 1)
                }.padding(.horizontal, 22).padding(.top, 14).padding(.bottom, 4)
                ForEach(peers.filter { $0.group == group }) { row in
                    DeviceRow(row: row, history: monitor.history[row.id] ?? []).padding(.horizontal, 12)
                }
            }
            if peers.contains(where: { $0.isGateway }) {
                Text("Screen relay latency measures the first hop only.").font(.caption)
                    .foregroundStyle(subdued).padding(.horizontal, 22).padding(.top, 5)
            }
            Divider().padding(.top, 10)
            HStack {
                Text("Updates every minute  ·  Hover for history")
                Spacer()
                Button("Quit Orbit") { NSApp.terminate(nil) }.buttonStyle(.plain)
            }.font(.system(size: 11)).foregroundStyle(subdued).padding(.horizontal, 22).frame(height: 40)
        }.frame(width: 404).fixedSize(horizontal: false, vertical: true)
        .background(RadialGradient(colors: [Color(red: 0.165, green: 0.16, blue: 0.235),
                                          Color(red: 0.092, green: 0.095, blue: 0.115)],
                                   center: .topLeading, startRadius: 4, endRadius: 290))
        .environment(\.colorScheme, .dark)
    }
}

@main @MainActor final class MenuApp: NSObject, NSApplicationDelegate {
    private let monitor = Monitor()
    private let popover = NSPopover()
    private lazy var item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)

    static func main() {
        let app = NSApplication.shared
        let delegate = MenuApp()
        app.setActivationPolicy(.accessory)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--preview" {
            Task {
                await monitor.refresh()
                let renderer = ImageRenderer(content: LinkPanel(monitor: monitor).environment(\.colorScheme, .dark))
                renderer.scale = 2
                guard let image = renderer.cgImage,
                      let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
                else { exit(1) }
                do { try png.write(to: URL(fileURLWithPath: CommandLine.arguments[2])) }
                catch { exit(1) }
                exit(monitor.error == nil ? 0 : 1)
            }
            return
        }
        let mark = ImageRenderer(content: Glyph(kind: "orbit").frame(width: 18, height: 18).foregroundStyle(.black))
        mark.scale = 2
        let image = mark.nsImage
        image?.isTemplate = true
        item.button?.image = image
        item.button?.setAccessibilityLabel("Orbit")
        popover.appearance = NSAppearance(named: .darkAqua)
        item.button?.target = self
        item.button?.action = #selector(toggle)
        popover.behavior = .transient
        let controller = NSHostingController(rootView: LinkPanel(monitor: monitor))
        controller.sizingOptions = [.preferredContentSize, .intrinsicContentSize]
        popover.contentViewController = controller
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(refresh),
                                                          name: NSWorkspace.didWakeNotification, object: nil)
        Timer.scheduledTimer(timeInterval: 60, target: self, selector: #selector(refresh), userInfo: nil, repeats: true)
        refresh()
    }
    @objc private func refresh() { Task { await monitor.refresh() } }
    @objc private func toggle() {
        guard let button = item.button else { return }
        if popover.isShown { popover.performClose(nil); return }
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        if (monitor.updated?.timeIntervalSinceNow ?? -60) < -30 { refresh() }
    }
}

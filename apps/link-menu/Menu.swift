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

struct DeviceRow: View {
    let row: LinkSample
    let history: [LinkSample]
    @State private var hover = false

    private var tint: Color { color(for: row) }
    private func color(for row: LinkSample) -> Color {
        if row.route.contains("中继") { return .orange }
        if row.route == "超时" || row.route == "检测失败" { return .red }
        return row.ms == nil ? .secondary : Color(red: 0.02, green: 0.61, blue: 0.47)
    }
    private var icon: String {
        switch row.url?.scheme {
        case "smb": return "externaldrive"
        case "vnc": return row.url?.port == nil ? "desktopcomputer" : "server.rack"
        default: return "laptopcomputer"
        }
    }
    var body: some View {
        Button {
            if let url = row.url { NSWorkspace.shared.open(url) }
        } label: {
            HStack(spacing: 7) {
                Image(systemName: icon).frame(width: 20).foregroundStyle(.secondary)
                Text(row.name).font(.system(size: 13, weight: .medium)).lineLimit(1).minimumScaleFactor(0.8)
                Spacer(minLength: 0)
                Text(row.route).font(.system(size: 11, weight: .medium)).foregroundStyle(tint)
                    .padding(.horizontal, 7).padding(.vertical, 3).background(tint.opacity(0.12), in: Capsule())
                HStack(alignment: .bottom, spacing: 2) {
                    ForEach(0..<(8 - history.count), id: \.self) { _ in
                        Circle().fill(Color.secondary.opacity(0.22)).frame(width: 3, height: 3)
                    }
                    ForEach(history.indices, id: \.self) { i in
                        let value = history[i].ms
                        Capsule().fill(value == nil ? Color.secondary.opacity(0.4) : color(for: history[i]))
                            .frame(width: 3, height: value.map { min(18, 3 + sqrt(CGFloat(max(0, $0)))) } ?? 2)
                    }
                }.frame(width: 38, height: 18, alignment: .bottomTrailing)
                Text(row.ms.map { "\($0) ms" } ?? "—").monospacedDigit().frame(width: 59, alignment: .trailing)
                Image(systemName: "arrow.up.right").font(.caption2).foregroundStyle(.secondary)
                    .opacity(row.url == nil ? 0 : 1)
            }
            .padding(.horizontal, 10).frame(height: 43)
            .background(Color.primary.opacity(hover && row.url != nil ? 0.06 : 0)).contentShape(Rectangle())
        }
        .buttonStyle(.plain).onHover { hover = $0 }
        .help(([row.url?.absoluteString ?? row.name] + history.map {
            $0.route + ($0.ms.map { " \($0) ms" } ?? "")
        }).joined(separator: "\n"))
    }
}

struct LinkPanel: View {
    @ObservedObject var monitor: Monitor

    private var groups: [String] {
        monitor.rows.map(\.group).reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: "point.3.connected.trianglepath.dotted")
                    .font(.title2).foregroundStyle(.white).frame(width: 36, height: 36)
                    .background(LinearGradient(colors: [.teal, .blue], startPoint: .topLeading, endPoint: .bottomTrailing),
                                in: RoundedRectangle(cornerRadius: 10))
                VStack(alignment: .leading, spacing: 2) {
                    Text("内网雷达").font(.system(size: 16, weight: .semibold))
                    if let date = monitor.updated {
                        Text((monitor.rows.first { $0.route == "本机" }?.name ?? "本机") + " · \(date.formatted(date: .omitted, time: .standard))").font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                Button { Task { await monitor.refresh() } } label: {
                    Label(monitor.busy ? "检测中" : "复测", systemImage: "arrow.clockwise")
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .foregroundStyle(Color.accentColor)
                        .background(Color.accentColor.opacity(0.1), in: Capsule())
                }.buttonStyle(.plain).disabled(monitor.busy)
            }
            if let error = monitor.error {
                Text(error).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            } else if monitor.rows.isEmpty {
                Text(monitor.busy ? "正在探测设备路径…" : "暂无设备").foregroundStyle(.secondary)
            }
            ForEach(groups, id: \.self) { group in
                VStack(alignment: .leading, spacing: 6) {
                    Text(group).font(.system(size: 12, weight: .semibold)).foregroundStyle(.secondary)
                    VStack(spacing: 0) {
                        let rows = monitor.rows.filter { $0.group == group }
                        ForEach(rows) { row in
                            if row.id != rows.first?.id { Divider().padding(.leading, 36) }
                            DeviceRow(row: row, history: monitor.history[row.id] ?? [])
                        }
                    }.background(Color.primary.opacity(0.045)).clipShape(RoundedRectangle(cornerRadius: 10))
                }
            }
            if monitor.rows.contains(where: { $0.url?.port != nil }) {
                Text("加速入口的延迟仅测到中转机").font(.caption).foregroundStyle(.secondary)
            }
            Divider()
            HStack {
                Text("每分钟刷新 · 最近 8 次延迟").font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button("退出") { NSApp.terminate(nil) }.buttonStyle(.plain).foregroundStyle(.secondary)
            }
        }.padding(16).frame(width: 390).fixedSize(horizontal: false, vertical: true)
        .background(Color(nsColor: .windowBackgroundColor))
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
                let renderer = ImageRenderer(content: LinkPanel(monitor: monitor).environment(\.colorScheme, .light))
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
        item.button?.image = NSImage(systemSymbolName: "network", accessibilityDescription: "内网雷达")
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

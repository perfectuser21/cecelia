import AppKit
import SwiftUI

@MainActor final class Monitor: ObservableObject {
    @Published var rows: [LinkSample] = []
    @Published var updated: Date?
    enum Phase { case idle, checking, repairing, confirming, reconnecting }
    @Published private(set) var phase = Phase.idle
    @Published private(set) var diagnosis: Probe.Diagnosis = .unknown
    @Published private(set) var lastTry: String?
    @Published private(set) var canReconnect = false
    @Published var error: String?
    var busy: Bool { phase != .idle }
    var relays: Set<String> { Set(rows.filter(\.isRelay).map(\.id)) }
    var history: [String: [LinkSample]] = [:]
    private var lastDiagnosis = Date.distantPast

    private func needsDiagnosis(_ samples: [LinkSample]) -> Bool {
        samples.filter(\.isRelay).count >= 2 && !samples.contains(where: \.direct)
    }

    private func diagnose(refresh: Bool) async -> Probe.Diagnosis {
        let result = await Probe.diagnose(refresh: refresh)
        lastDiagnosis = Date()
        return result
    }

    func refresh(tryDirect: Bool = false) async {
        guard !busy, !tryDirect || !relays.isEmpty else { return }
        phase = tryDirect ? .repairing : .checking
        defer { phase = .idle }
        if tryDirect || lastDiagnosis.timeIntervalSinceNow <= -100 {
            canReconnect = false
        }
        let targets: Set<String> = tryDirect ? relays : []
        let before = tryDirect ? await diagnose(refresh: true) : .unknown
        await check(targets: targets, before: before)
    }

    func requestReconnect() async {
        guard !busy, canReconnect, diagnosis == .missing, needsDiagnosis(rows) else { return }
        phase = .confirming
        defer { phase = .idle }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Reconnect Tailscale on this Mac?"
        alert.informativeText = "SSH, SMB transfers and Screen Sharing may disconnect. You may need local access if Tailscale fails to reconnect."
        alert.addButton(withTitle: "Cancel").keyEquivalent = "\r"
        alert.addButton(withTitle: "Reconnect").keyEquivalent = ""
        guard alert.runModal() == .alertSecondButtonReturn else { return }

        phase = .reconnecting
        canReconnect = false
        diagnosis = .unknown
        do {
            let current = try await Probe.scan()
            guard needsDiagnosis(current), await diagnose(refresh: false) == .missing else {
                lastTry = "Reconnect skipped. Network conditions changed."
                update(current)
                return
            }
            let targets = Set(current.filter(\.isRelay).map(\.id))
            try await Tunnel.reconnect()
            await check(targets: targets, before: .unknown)
        } catch {
            fail("Reconnect failed. " + error.localizedDescription)
        }
    }

    private func check(targets: Set<String>, before: Probe.Diagnosis) async {
        do {
            let next = try await Probe.scan(retrying: targets)
            if !targets.isEmpty {
                diagnosis = await diagnose(refresh: false)
                canReconnect = before == .missing && diagnosis == .missing && needsDiagnosis(next)
                let checked = next.filter { targets.contains($0.id) }
                let improved = checked.filter(\.direct).count
                let remaining = checked.filter(\.isRelay).count
                let missing = targets.count - improved - remaining
                let time = Date().formatted(date: .omitted, time: .shortened)
                let action = phase == .reconnecting ? "Reconnect" : "Repair"
                lastTry = "\(action)  ·  \(time)  ·  \(improved) now direct  ·  \(remaining) still relayed"
                    + (missing > 0 ? "  ·  \(missing) unavailable" : "")
            } else if !needsDiagnosis(next) {
                canReconnect = false
                diagnosis = .unknown
                lastDiagnosis = .distantPast
            } else if lastDiagnosis.timeIntervalSinceNow <= -300 {
                diagnosis = await diagnose(refresh: false)
            }
            update(next)
        } catch {
            fail(error.localizedDescription)
        }
    }

    private func update(_ next: [LinkSample]) {
        for row in next {
            history[row.id] = Array(((history[row.id] ?? []) + [row]).suffix(8))
        }
        rows = next
        updated = Date()
        error = nil
    }

    private func fail(_ message: String) {
        canReconnect = false
        diagnosis = .unknown
        lastDiagnosis = .distantPast
        updated = nil
        lastTry = nil
        rows = []
        error = message
    }
}

private let bright = Color(white: 0.97)
private let subdued = Color(white: 0.74)

private struct Frost: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
        let pane = NSVisualEffectView()
        pane.blendingMode = .behindWindow
        pane.material = .hudWindow
        pane.state = .active
        pane.appearance = NSAppearance(named: .darkAqua)
        return pane
    }

    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {}
}

private struct PanelSurface: View {
    let snapshot: Bool
    @Environment(\.accessibilityReduceTransparency) private var opaque

    var body: some View {
        ZStack {
            if opaque {
                Color(white: 0.10)
            } else {
                if snapshot {
                    LinearGradient(colors: [Color(white: 0.21), Color(white: 0.08), Color(white: 0.18)],
                                   startPoint: .leading, endPoint: .bottomTrailing)
                } else {
                    Frost().overlay(.black.opacity(0.19))
                }
                RadialGradient(colors: [.white.opacity(0.13), .clear], center: .topLeading,
                               startRadius: 0, endRadius: 290)
                LinearGradient(stops: [.init(color: .clear, location: 0.53),
                                       .init(color: .white.opacity(0.035), location: 0.68),
                                       .init(color: .clear, location: 0.81)],
                               startPoint: .topLeading, endPoint: .bottomTrailing)
            }
        }.allowsHitTesting(false)
    }
}

private struct Glass: View {
    let radius: CGFloat
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        shape.fill(LinearGradient(colors: [.white.opacity(0.12), .white.opacity(0.035)],
                                  startPoint: .topLeading, endPoint: .bottomTrailing))
            .overlay(shape.strokeBorder(LinearGradient(colors: [.white.opacity(0.39), .white.opacity(0.07),
                                                                .white.opacity(0.19)],
                                                       startPoint: .topLeading, endPoint: .bottomTrailing),
                                        lineWidth: 0.8))
    }
}

private struct Glyph: View {
    let kind: String

    var body: some View {
        Canvas { context, size in
            context.scaleBy(x: size.width / 24, y: size.height / 24)
            func line(_ path: Path) {
                context.stroke(path, with: .foreground,
                    style: StrokeStyle(lineWidth: 1.65, lineCap: .round, lineJoin: .round))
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
                dot(0, 0, 1.5)
                dot(10.5, -1.8, 1.5)
            case "refresh":
                var arc = Path()
                arc.addArc(center: CGPoint(x: 12, y: 12), radius: 8.5,
                           startAngle: .degrees(5), endAngle: .degrees(330), clockwise: false)
                line(arc)
                segment(19.5, 2.5, 19.5, 8)
                segment(14, 8, 19.5, 8)
            case "arrow":
                segment(5, 19, 19, 5)
                segment(6, 5, 19, 5)
                segment(19, 5, 19, 18)
            case "mini":
                rect(2, 5, 20, 14, 4)
                segment(6, 14, 9, 14)
                dot(18, 14, 0.9)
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

private extension LinkSample {
    var direct: Bool { !isLocal && !isRelay && !isFailure && ms != nil }

    var ringTone: Color {
        if direct { return .white }
        return Color(white: isRelay ? 0.57 : 0.28)
    }
}

private struct PathOverview: View {
    @ObservedObject var monitor: Monitor
    let peers: [LinkSample]
    private var direct: Int { peers.filter(\.direct).count }
    private var relayed: Int { monitor.relays.count }
    private var unavailable: Int { peers.count - direct - relayed }

    private var guidance: String {
        if monitor.phase == .repairing { return "Refreshing UDP and retrying paths…" }
        if monitor.phase == .reconnecting { return "Rechecking paths and Tailscale…" }
        if relayed > 0 {
            switch monitor.diagnosis {
            case .missing: return "UDP works. No public endpoint."
            case .blocked: return "UDP test failed. Try another network."
            case .mapped: return "UDP works. Check the relayed devices."
            case .unknown: return monitor.relays.count >= 2 && direct == 0 ? "No direct paths. Run Repair." : "Check UDP and retry relayed devices."
            }
        }
        return unavailable > 0 ? "Check unavailable devices and refresh." : "All devices are connected directly."
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                ZStack {
                    ForEach(peers.indices, id: \.self) { index in
                        let step = 1 / CGFloat(peers.count)
                        Circle().trim(from: CGFloat(index) * step, to: (CGFloat(index) + 0.88) * step)
                            .stroke(peers[index].ringTone, lineWidth: 2.6).rotationEffect(.degrees(-90))
                    }
                    Text("\(peers.count)").font(.system(size: 14, weight: .semibold, design: .rounded))
                }.frame(width: 34, height: 34).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(direct) direct  ·  \(relayed) relayed" + (unavailable > 0 ? "  ·  \(unavailable) unavailable" : ""))
                        .font(.system(size: 13, weight: .semibold))
                    Text(guidance).font(.system(size: 11)).foregroundStyle(subdued)
                }.lineLimit(1).minimumScaleFactor(0.82)
                Spacer(minLength: 0)
                Button {
                    Task { await monitor.refresh(tryDirect: true) }
                } label: {
                    Text(monitor.phase == .repairing ? "Repairing…" : "Repair")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white).frame(width: 84, height: 31)
                        .background(Glass(radius: 15.5))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain).disabled(monitor.busy || relayed == 0)
                .help("Refresh UDP mappings and retry relayed devices. This does not restart Tailscale.")
            }
            if monitor.canReconnect {
                HStack {
                    Text("No public mapping. Sessions may drop.").font(.caption)
                    Spacer(minLength: 2)
                    Button { Task { await monitor.requestReconnect() } } label: {
                        Text("Reconnect…").font(.system(size: 12, weight: .semibold))
                            .frame(width: 96, height: 29).background(Glass(radius: 14.5))
                            .contentShape(Capsule())
                    }.buttonStyle(.plain).disabled(monitor.busy)
                }
            }
            if let lastTry = monitor.lastTry, monitor.phase != .repairing, monitor.phase != .reconnecting {
                Text(lastTry).font(.caption).foregroundStyle(bright)
                    .lineLimit(1).minimumScaleFactor(0.85)
            }
        }
        .padding(.horizontal, 13).padding(.vertical, 12)
        .background(Glass(radius: 16))
        .padding(.horizontal, 14).padding(.bottom, 3)
    }
}

struct DeviceRow: View {
    let row: LinkSample
    let history: [LinkSample]
    @State private var hover = false
    var body: some View {
        Button {
            if let url = row.url { NSWorkspace.shared.open(url) }
        } label: {
            HStack(spacing: 0) {
                Glyph(kind: row.icon ?? "server")
                    .frame(width: 20, height: 20).foregroundStyle(hover ? bright : subdued)
                    .padding(.trailing, 12)
                Text(row.name).font(.system(size: 13, weight: .medium))
                    .frame(width: 122, alignment: .leading)
                Group {
                    if row.direct {
                        Circle().fill(.white)
                    } else if row.isRelay {
                        Circle().strokeBorder(Color(white: 0.78), lineWidth: 1.2)
                    } else {
                        Capsule().fill(subdued).frame(height: 1.5)
                    }
                }.frame(width: 7, height: 7).padding(.trailing, 7)
                Text(row.pathLabel).font(.system(size: 12)).foregroundStyle(row.direct ? bright : row.isRelay ? Color(white: 0.78) : subdued)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let value = row.ms {
                    Text("\(value)").font(.system(size: 14, weight: .medium)).monospacedDigit()
                    Text("ms").font(.system(size: 11)).foregroundStyle(subdued).padding(.leading, 4)
                } else {
                    Text("—").foregroundStyle(subdued)
                }
                if row.url != nil {
                    Glyph(kind: "arrow").frame(width: 13, height: 13)
                        .foregroundStyle(bright).opacity(hover ? 1 : 0.64)
                        .frame(width: 19, alignment: .trailing)
                } else { Color.clear.frame(width: 19, height: 1) }
            }
            .lineLimit(1).minimumScaleFactor(0.8)
            .padding(.horizontal, 10).frame(height: 41)
            .background(bright.opacity(hover && row.url != nil ? 0.10 : 0), in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).onHover { hover = $0 }
        .help(([row.url?.absoluteString ?? row.name] + history.map {
            $0.pathLabel + ($0.ms.map { " \($0) ms" } ?? "")
        }).joined(separator: "\n"))
    }
}

struct LinkPanel: View {
    var snapshot = false
    @ObservedObject var monitor: Monitor
    private var peers: [LinkSample] { monitor.rows.filter { !$0.isLocal } }
    private var groups: [String] {
        peers.map(\.group).reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                Glyph(kind: "orbit").frame(width: 27, height: 27).foregroundStyle(.white)
                    .frame(width: 41, height: 41).background(Glass(radius: 13))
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
                    Group {
                        if monitor.busy {
                            Image(systemName: "ellipsis")
                        } else {
                            Glyph(kind: "refresh").frame(width: 18, height: 18)
                        }
                    }.foregroundStyle(bright)
                        .frame(width: 31, height: 31).background(Glass(radius: 15.5))
                        .contentShape(Circle())
                }.buttonStyle(.plain).disabled(monitor.busy).help("Refresh paths").accessibilityLabel("Refresh paths")
            }.padding(.horizontal, 21).frame(height: 72)
            if !peers.isEmpty { PathOverview(monitor: monitor, peers: peers) }
            if let error = monitor.error {
                Text(error).foregroundStyle(bright).fixedSize(horizontal: false, vertical: true).padding(22)
            } else if peers.isEmpty {
                Text(monitor.busy ? "Checking paths…" : "No devices").foregroundStyle(subdued).padding(22)
            }
            ForEach(groups, id: \.self) { group in
                HStack(spacing: 12) {
                    Text(group).tracking(1.5).font(.system(size: 10, weight: .semibold)).foregroundStyle(subdued)
                    Rectangle().fill(LinearGradient(colors: [.white.opacity(0.17), .white.opacity(0.045)],
                                                    startPoint: .leading, endPoint: .trailing)).frame(height: 0.8)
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
        }.frame(width: 410).fixedSize(horizontal: false, vertical: true)
        .foregroundStyle(bright)
        .background(PanelSurface(snapshot: snapshot))
        .tint(.white)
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
        if CommandLine.arguments.count == 3, ["--preview", "--preview-retry"].contains(CommandLine.arguments[1]) {
            Task {
                await monitor.refresh()
                if CommandLine.arguments[1] == "--preview-retry", monitor.error == nil {
                    await monitor.refresh(tryDirect: true)
                }
                let renderer = ImageRenderer(content: LinkPanel(snapshot: true, monitor: monitor).environment(\.colorScheme, .dark))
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

import Foundation

struct LinkSample: Identifiable {
    let id: String
    let group: String
    let name: String
    let route: String
    let ms: Int?
    let url: URL?
}

enum Probe {
    struct Target: Decodable {
        let ip: String
        let name: String
        let group: String
        let url: URL?
        let relayHost: String?
    }

    struct Status: Decodable {
        struct Node: Decodable {
            let TailscaleIPs: [String]?
            let Online: Bool
        }
        let BackendState: String
        let `Self`: Node?
        let Peer: [String: Node]?

        func inactiveRoute(_ ip: String) -> String? {
            if self.Self?.TailscaleIPs?.contains(ip) == true { return "本机" }
            guard let peer = Peer?.values.first(where: { $0.TailscaleIPs?.contains(ip) == true })
            else { return "未找到" }
            return peer.Online ? nil : "离线"
        }
    }

    struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ text: String) { errorDescription = text }
    }

    static func scan() async throws -> [LinkSample] {
        let decoder = JSONDecoder()
        guard let file = Bundle.main.url(forResource: "Peers", withExtension: "json"),
              let targets = try? decoder.decode([Target].self, from: Data(contentsOf: file)),
              !targets.isEmpty, Set(targets.map(\.ip)).count == targets.count else {
            throw Failure("设备清单缺失或格式有误")
        }
        let candidates = ["/Applications/Tailscale.app/Contents/MacOS/Tailscale",
                          NSHomeDirectory() + "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
                          "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"]
        guard let cli = candidates.first(where: FileManager.default.isExecutableFile(atPath:)) else {
            throw Failure("请先安装 Tailscale")
        }
        let data = try await run(cli, ["status", "--json"])
        let status = try connectedStatus(data)
        let relay = targets.compactMap(\.relayHost).first
        return await withTaskGroup(of: (Int, LinkSample).self) { tasks in
            for (index, target) in targets.enumerated() {
                tasks.addTask {
                    let result: (String, Int?)
                    if let reason = status.inactiveRoute(target.ip) {
                        result = (reason, nil)
                    } else if let output = try? await run(cli, ["ping", "--c", "4", "--timeout=2s", target.ip]) {
                        result = parse(String(decoding: output, as: UTF8.self), relayHost: relay)
                    } else {
                        result = ("检测失败", nil)
                    }
                    let canOpen = result.0 != "本机" && ["smb", "vnc"].contains(target.url?.scheme ?? "")
                    let link = canOpen ? target.url : nil
                    return (index, LinkSample(id: target.ip, group: target.group, name: target.name,
                                              route: result.0, ms: result.1, url: link))
                }
            }
            var rows: [(Int, LinkSample)] = []
            for await row in tasks { rows.append(row) }
            return rows.sorted { $0.0 < $1.0 }.map(\.1)
        }
    }

    static func connectedStatus(_ data: Data) throws -> Status {
        guard !data.isEmpty else { throw Failure("Tailscale 没有返回状态，请稍后复测") }
        guard let status = try? JSONDecoder().decode(Status.self, from: data) else {
            throw Failure("无法解析 Tailscale 返回的状态")
        }
        switch status.BackendState {
        case "Running": return status
        case "NeedsLogin": throw Failure("请先登录 Tailscale")
        case "Stopped": throw Failure("Tailscale 已断开，请重新连接")
        default: throw Failure("Tailscale 尚未就绪（\(status.BackendState)），请稍后复测")
        }
    }

    static func parse(_ output: String, relayHost: String?) -> (String, Int?) {
        let pattern = #/^pong from .+ via (\S+) in ([0-9.]+)(ms|s|µs|ns)$/#
        for line in output.split(whereSeparator: \.isNewline).reversed() {
            guard let m = line.wholeMatch(of: pattern), let duration = Double(m.2), duration < 1e9 else { continue }
            let factors = ["s": 1000.0, "ms": 1, "µs": 0.001, "ns": 0.000001]
            guard let factor = factors[String(m.3)] else { continue }
            let ms = Int((duration * factor).rounded())
            let path = String(m.1)
            if path == "DERP(sfo)" { return ("旧金山中继", ms) }
            if path.hasPrefix("DERP(") { return ("其他中继", ms) }
            if path.hasPrefix("peer-relay(") {
                if let relayHost, path.hasPrefix("peer-relay(\(relayHost):") { return ("杭州中继", ms) }
                return ("其他中继", ms)
            }
            if path.hasPrefix("[") { return ("IPv6 直连", ms) }
            guard path.wholeMatch(of: #/([0-9]+\.){3}[0-9]+:[0-9]+/#) != nil else { continue }
            let lan = path.hasPrefix("192.168.") || path.hasPrefix("10.") ||
                path.range(of: #"^172\.(1[6-9]|2\d|3[01])\."#, options: .regularExpression) != nil
            return (lan ? "局域网" : "IPv4 直连", ms)
        }
        return (output.contains("timed out") ? "超时" : "检测失败", nil)
    }

    // 中继有有效回包时，命令仍可能以非零状态退出。
    static func run(_ cli: String, _ arguments: [String]) async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: cli)
                process.arguments = arguments
                var environment = ProcessInfo.processInfo.environment
                environment["TAILSCALE_BE_CLI"] = "1"
                process.environment = environment
                let pipe = Pipe()
                process.standardOutput = pipe
                process.standardError = arguments.first == "status" ? FileHandle.nullDevice : pipe
                do { try process.run() } catch {
                    continuation.resume(throwing: Failure("无法启动 Tailscale 命令"))
                    return
                }
                let timeout = DispatchWorkItem {
                    if process.isRunning { kill(process.processIdentifier, SIGKILL) }
                }
                DispatchQueue.global().asyncAfter(deadline: .now() + 14, execute: timeout)
                let output = pipe.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                timeout.cancel()
                continuation.resume(returning: output)
            }
        }
    }
}

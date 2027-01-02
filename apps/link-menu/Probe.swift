import Foundation
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

struct LinkSample: Identifiable {
    let id: String
    let group: String
    let name: String
    let route: String
    let ms: Int?
    let url: URL?
    let icon: String?

    init(id: String, group: String, name: String, route: String, ms: Int?, url: URL?, icon: String? = nil) {
        self.id = id
        self.group = group
        self.name = name
        self.route = route
        self.ms = ms
        self.url = url
        self.icon = icon
    }

    var isLocal: Bool { route == "本机" }
    var isRelay: Bool { route.hasSuffix("中继") }
    var isFailure: Bool { route == "超时" || route == "检测失败" }
    var isGateway: Bool { url?.scheme == "vnc" && (icon == "relay" || (icon == nil && (url?.port ?? 5900) != 5900)) }

    var pathLabel: String {
        switch route {
        case "本机": return "This Mac"
        case "未找到": return "Not Found"
        case "离线": return "Offline"
        case "超时": return "Timed Out"
        case "检测失败": return "Failed"
        case "IPv6 直连": return "IPv6 Direct"
        case "IPv4 直连": return "IPv4 Direct"
        case "局域网": return "LAN"
        case "旧金山中继": return "SFO Relay"
        case "杭州中继": return "Hangzhou Relay"
        case "其他中继": return "Peer Relay"
        default: return isRelay ? "\(route.dropLast(2)) Relay" : "Unknown"
        }
    }
}

enum Probe {
    struct Target: Decodable {
        let ip: String
        let name: String
        let group: String
        let url: URL?
        let relayHost: String?
        let icon: String?
    }

    struct Status: Decodable {
        struct Node: Decodable {
            let TailscaleIPs: [String]?
            let Online: Bool
            let Addrs: [String]?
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

    struct Ping {
        let arguments: [String]
        let deadline: TimeInterval

        init(ip: String, retrying: Set<String>) {
            let attempts = retrying.contains(ip) ? 12 : 4
            arguments = ["ping", "--c", String(attempts), "--timeout=2s", "--until-direct", ip]
            deadline = TimeInterval(2 * attempts + 6)
        }
    }

    private static func executable() throws -> String {
        let candidates = ["/Applications/Tailscale.app/Contents/MacOS/Tailscale",
                          NSHomeDirectory() + "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
                          "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"]
        guard let cli = candidates.first(where: FileManager.default.isExecutableFile(atPath:)) else {
            throw Failure("Install Tailscale to get started.")
        }
        return cli
    }

    enum Diagnosis: Equatable {
        case mapped, missing, blocked, unknown
    }

    struct Netcheck: Decodable {
        let UDP: Bool
        let GlobalV4: String?
    }

    private struct Endpoint {
        let host: String
        let port: UInt16
        let isPublic: Bool

        init?(_ endpoint: String) {
            guard let split = endpoint.lastIndex(of: ":"),
                  let port = UInt16(endpoint[endpoint.index(after: split)...]), port > 0 else { return nil }
            self.port = port
            let address = endpoint[..<split]
            if address.hasPrefix("["), address.hasSuffix("]") {
                var v6 = in6_addr()
                guard inet_pton(AF_INET6, String(address.dropFirst().dropLast()), &v6) == 1 else { return nil }
                var buffer = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
                guard inet_ntop(AF_INET6, &v6, &buffer, socklen_t(buffer.count)) != nil else { return nil }
                host = String(cString: buffer)
                isPublic = withUnsafeBytes(of: v6) { $0[0] & 0xe0 == 0x20 }
            } else {
                var v4 = in_addr()
                host = String(address)
                guard inet_pton(AF_INET, host, &v4) == 1 else { return nil }
                let ip = UInt32(bigEndian: v4.s_addr)
                let a = ip >> 24, b = (ip >> 16) & 255
                isPublic = a > 0 && a < 224 && a != 10 && a != 127 &&
                    !(a == 100 && (64...127).contains(b)) && !(a == 169 && b == 254) &&
                    !(a == 172 && (16...31).contains(b)) && !(a == 192 && b == 168) &&
                    !(a == 198 && (18...19).contains(b))
            }
        }
    }

    private static func localAddresses() -> Set<String> {
        var first: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&first) == 0, let first else { return [] }
        defer { freeifaddrs(first) }
        var result = Set<String>()
        for item in sequence(first: first, next: { $0.pointee.ifa_next }) {
            guard let addr = item.pointee.ifa_addr else { continue }
            let family = Int32(addr.pointee.sa_family)
            guard family == AF_INET || family == AF_INET6 else { continue }
            let size = family == AF_INET ? MemoryLayout<sockaddr_in>.size : MemoryLayout<sockaddr_in6>.size
            var buffer = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(addr, socklen_t(size), &buffer, socklen_t(buffer.count), nil, 0, NI_NUMERICHOST) == 0 {
                result.insert(String(cString: buffer))
            }
        }
        return result
    }

    static func diagnosis(check: Netcheck, addresses: [String]?, local: Set<String>) -> Diagnosis {
        guard check.UDP else { return .blocked }
        guard let addresses, !addresses.isEmpty, !local.isEmpty else { return .unknown }
        let endpoints = addresses.compactMap(Endpoint.init)
        guard endpoints.count == addresses.count else { return .unknown }
        let localPorts = Set(endpoints.filter { !$0.isPublic && local.contains($0.host) }.map(\.port))
        let publicV4 = check.GlobalV4.flatMap(Endpoint.init)?.host
        for endpoint in endpoints where endpoint.isPublic {
            if !local.contains(endpoint.host) || endpoint.host == publicV4 ||
                (localPorts.count == 1 && !localPorts.contains(endpoint.port)) {
                return .mapped
            }
        }
        guard localPorts.count == 1, endpoints.allSatisfy({ local.contains($0.host) && localPorts.contains($0.port) })
        else { return .unknown }
        return .missing
    }

    static func diagnose(refresh: Bool) async -> Diagnosis {
        do {
            let cli = try executable()
            if refresh {
                _ = try await run(cli, ["debug", "restun"], requireSuccess: true)
                try await Task.sleep(nanoseconds: 3_000_000_000)
            }
            let data = try await run(cli, ["netcheck", "--format=json"], requireSuccess: true)
            let check = try JSONDecoder().decode(Netcheck.self, from: data)
            let status = try connectedStatus(await run(cli, ["status", "--json"], requireSuccess: true))
            return diagnosis(check: check, addresses: status.Self?.Addrs, local: localAddresses())
        } catch {
            return .unknown
        }
    }

    static func scan(retrying: Set<String> = []) async throws -> [LinkSample] {
        let decoder = JSONDecoder()
        guard let file = Bundle.main.url(forResource: "Peers", withExtension: "json"),
              let targets = try? decoder.decode([Target].self, from: Data(contentsOf: file)),
              !targets.isEmpty, Set(targets.map(\.ip)).count == targets.count else {
            throw Failure("Missing or invalid device list.")
        }
        let cli = try executable()
        let data = try await run(cli, ["status", "--json"])
        let status = try connectedStatus(data)
        let relay = targets.compactMap(\.relayHost).first
        return await withTaskGroup(of: (Int, LinkSample).self) { tasks in
            for (index, target) in targets.enumerated() {
                tasks.addTask {
                    let ping = Ping(ip: target.ip, retrying: retrying)
                    let result: (String, Int?)
                    if let reason = status.inactiveRoute(target.ip) {
                        result = (reason, nil)
                    } else if let output = try? await run(cli, ping.arguments, deadline: ping.deadline) {
                        result = parse(String(decoding: output, as: UTF8.self), relayHost: relay)
                    } else {
                        result = ("检测失败", nil)
                    }
                    let canOpen = result.0 != "本机" && ["smb", "vnc"].contains(target.url?.scheme ?? "")
                    let link = canOpen ? target.url : nil
                    return (index, LinkSample(id: target.ip, group: target.group, name: target.name,
                                              route: result.0, ms: result.1, url: link, icon: target.icon))
                }
            }
            var rows: [(Int, LinkSample)] = []
            for await row in tasks { rows.append(row) }
            return rows.sorted { $0.0 < $1.0 }.map(\.1)
        }
    }

    static func connectedStatus(_ data: Data) throws -> Status {
        guard !data.isEmpty else { throw Failure("Tailscale returned no status. Try again.") }
        guard let status = try? JSONDecoder().decode(Status.self, from: data) else {
            throw Failure("Could not read Tailscale status.")
        }
        switch status.BackendState {
        case "Running": return status
        case "NeedsLogin": throw Failure("Sign in to Tailscale.")
        case "Stopped": throw Failure("Tailscale is disconnected. Reconnect to continue.")
        default: throw Failure("Tailscale is not ready (\(status.BackendState)). Try again.")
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
            if path.hasPrefix("DERP(") {
                guard let match = path.wholeMatch(of: #/DERP\(([a-zA-Z0-9-]{1,8})\)/#) else {
                    return ("DERP中继", ms)
                }
                return ("\(match.1.uppercased())中继", ms)
            }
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
    static func run(_ cli: String, _ arguments: [String], deadline: TimeInterval = 14,
                    requireSuccess: Bool = false) async throws -> Data {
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
                process.standardError = requireSuccess || arguments.first == "status" ? FileHandle.nullDevice : pipe
                do { try process.run() } catch {
                    continuation.resume(throwing: Failure("Could not launch the Tailscale CLI."))
                    return
                }
                let timeout = DispatchWorkItem {
                    if process.isRunning { kill(process.processIdentifier, SIGKILL) }
                }
                DispatchQueue.global().asyncAfter(deadline: .now() + deadline, execute: timeout)
                let output = pipe.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                timeout.cancel()
                if requireSuccess && process.terminationStatus != 0 {
                    continuation.resume(throwing: Failure("Tailscale command failed."))
                } else {
                    continuation.resume(returning: output)
                }
            }
        }
    }
}

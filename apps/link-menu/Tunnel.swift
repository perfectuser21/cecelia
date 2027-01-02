import Foundation

enum Tunnel {
    static func connectedService(in list: String) -> UUID? {
        let pattern = #/^\s*\*\s+\(Connected\)\s+([A-Fa-f0-9-]{36})\s+VPN\s+\(io\.tailscale\.ipn\.macsys\)\s+"Tailscale"\s+\[.*$/#
        let matches = list.split(whereSeparator: \.isNewline).compactMap { line -> UUID? in
            guard let match = line.wholeMatch(of: pattern) else { return nil }
            return UUID(uuidString: String(match.1))
        }
        return matches.count == 1 ? matches[0] : nil
    }

    private static func connectedID() async throws -> UUID? {
        let data = try await Probe.run("/usr/sbin/scutil", ["--nc", "list"], deadline: 4, requireSuccess: true)
        return connectedService(in: String(decoding: data, as: UTF8.self))
    }

    static func reconnect() async throws {
        guard let id = try await connectedID() else {
            throw Probe.Failure("No unique connected Tailscale VPN. Reconnect manually in Tailscale.")
        }
        let cycle = #"""
        trap '' HUP
        (
            for delay in 8 5 10; do
                /bin/sleep "$delay"
                state=$(/usr/sbin/scutil --nc status "$1" | /usr/bin/head -n 1)
                case "$state" in
                    Connected) exit 0 ;;
                    Disconnected) /usr/sbin/scutil --nc start "$1" ;;
                esac
            done
        ) </dev/null >/dev/null 2>&1 &
        guard_pid=$!
        kill -0 "$guard_pid" || exit 1
        /usr/sbin/scutil --nc stop "$1" >/dev/null 2>&1 || exit 1
        /bin/sleep 3
        /usr/sbin/scutil --nc start "$1" >/dev/null 2>&1
        echo requested
        """#
        let output = try await Probe.run("/bin/sh", ["-c", cycle, "orbit", id.uuidString], deadline: 12)
        let requested = String(decoding: output, as: UTF8.self).contains("requested")
        for _ in 0..<25 {
            try await Task.sleep(nanoseconds: 1_000_000_000)
            if try await connectedID() == id {
                if requested { return }
                break
            }
        }
        throw Probe.Failure("Could not verify reconnection. Check Tailscale and reconnect manually.")
    }
}

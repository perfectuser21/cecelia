import Foundation

@main
enum Tests {
    static func main() async throws {
        setenv("TAILSCALE_BE_CLI", "0", 1)
        let mode = try await Probe.run("/usr/bin/printenv", ["TAILSCALE_BE_CLI"])
        precondition(mode == Data("1\n".utf8), "菜单栏启动的 Tailscale 子进程必须使用命令行模式")

        let data = Data("""
        {"BackendState":"Running","Self":{"TailscaleIPs":["100.64.0.1"],"Online":true},
        "Peer":{"a":{"TailscaleIPs":["100.64.0.2"],"Online":false},
                "b":{"TailscaleIPs":["100.64.0.3"],"Online":true}}}
        """.utf8)
        let status = try Probe.connectedStatus(data)
        for (input, reason) in [
            ("", "没有返回状态"),
            ("not json", "无法解析"),
            (#"{"BackendState":"NeedsLogin"}"#, "登录"),
            (#"{"BackendState":"Stopped"}"#, "已断开"),
            (#"{"BackendState":"Starting"}"#, "尚未就绪")
        ] {
            do {
                _ = try Probe.connectedStatus(Data(input.utf8))
                preconditionFailure("未识别状态异常")
            } catch let error as Probe.Failure {
                precondition(error.localizedDescription.contains(reason))
            }
        }
        precondition(status.inactiveRoute("100.64.0.1") == "本机")
        precondition(status.inactiveRoute("100.64.0.2") == "离线")
        precondition(status.inactiveRoute("100.64.0.3") == nil)
        precondition(status.inactiveRoute("100.64.0.4") == "未找到")

        let results: [(String, String, Int)] = [
            ("DERP(sfo) in 1.22s", "旧金山中继", 1220),
            ("peer-relay(192.0.2.5:40000:vni:123) in 112ms", "杭州中继", 112),
            ("peer-relay(192.0.2.51:40000:vni:123) in 111ms", "其他中继", 111),
            ("[2001:db8::5]:51234 in 9ms", "IPv6 直连", 9),
            ("172.16.0.2:1234 in 1ms", "局域网", 1),
            ("10.0.0.5:2345 in 801µs", "局域网", 1),
            ("203.0.113.12:1234 in 56ms", "IPv4 直连", 56)
        ]
        for (line, route, ms) in results {
            let text = """
            pong from node (100.64.0.3) via DERP(sfo) in 341ms
            pong from node (100.64.0.3) via \(line)
            direct connection not established
            """
            precondition(Probe.parse(text, relayHost: "192.0.2.5") == (route, ms))
        }
        precondition(Probe.parse("ping timed out", relayHost: nil) == ("超时", nil))
        precondition(Probe.parse("invalid", relayHost: nil) == ("检测失败", nil))
        print("设备状态及路径解析测试通过")
    }
}

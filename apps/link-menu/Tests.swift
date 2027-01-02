import Foundation

@main
enum Tests {
    static func main() async throws {
        setenv("TAILSCALE_BE_CLI", "0", 1)
        let mode = try await Probe.run("/usr/bin/printenv", ["TAILSCALE_BE_CLI"])
        precondition(mode == Data("1\n".utf8), "菜单栏启动的 Tailscale 子进程必须使用命令行模式")

        let retrying: Set<String> = ["100.64.0.3"]
        let standard = Probe.Ping(ip: "100.64.0.4", retrying: retrying)
        let retry = Probe.Ping(ip: "100.64.0.3", retrying: retrying)
        precondition(standard.arguments == ["ping", "--c", "4", "--timeout=2s", "--until-direct", "100.64.0.4"])
        precondition(retry.arguments == ["ping", "--c", "12", "--timeout=2s", "--until-direct", "100.64.0.3"])
        precondition(standard.deadline == 14 && retry.deadline == 30)

        let local: Set<String> = ["192.168.1.7", "2001:db8::1"]
        let onlyLocal = ["192.168.1.7:62015", "[2001:db8::1]:62015"]
        let check = try JSONDecoder().decode(Probe.Netcheck.self, from: Data("""
        {"UDP":true,"GlobalV4":"203.0.113.10:45000"}
        """.utf8))
        func diagnose(_ addresses: [String]?) -> Probe.Diagnosis {
            Probe.diagnosis(check: check, addresses: addresses, local: local)
        }
        precondition(diagnose(onlyLocal) == .missing)
        precondition(diagnose(onlyLocal + ["[2001:db8::1]:59100"]) == .mapped)
        precondition(diagnose(onlyLocal + ["203.0.113.10:47123"]) == .mapped)
        precondition(diagnose(["[2001:db8::1]:62015"]) == .unknown)
        precondition(diagnose(["192.168.10.2:62100"]) == .unknown)
        precondition(diagnose(onlyLocal + ["invalid"]) == .unknown)
        precondition(diagnose([]) == .unknown && diagnose(nil) == .unknown)
        precondition(Probe.diagnosis(check: check, addresses: onlyLocal, local: []) == .unknown)
        precondition(Probe.diagnosis(check: check, addresses: ["203.0.113.10:41641"],
                                     local: ["203.0.113.10"]) == .mapped)
        let blocked = Probe.Netcheck(UDP: false, GlobalV4: nil)
        precondition(Probe.diagnosis(check: blocked, addresses: onlyLocal, local: local) == .blocked)
        do {
            _ = try await Probe.run("/usr/bin/false", [], requireSuccess: true)
            preconditionFailure("诊断命令失败不能继续报告成功")
        } catch is Probe.Failure {}

        let data = Data("""
        {"BackendState":"Running","Self":{"TailscaleIPs":["100.64.0.1"],"Addrs":["192.168.1.7:62015"],"Online":true},
        "Peer":{"a":{"TailscaleIPs":["100.64.0.2"],"Online":false},
                "b":{"TailscaleIPs":["100.64.0.3"],"Online":true}}}
        """.utf8)
        let status = try Probe.connectedStatus(data)
        precondition(diagnose(status.Self?.Addrs) == .missing)
        for (input, reason) in [
            ("", "returned no status"),
            ("not json", "Could not read"),
            (#"{"BackendState":"NeedsLogin"}"#, "Sign in"),
            (#"{"BackendState":"Stopped"}"#, "disconnected"),
            (#"{"BackendState":"Starting"}"#, "not ready")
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

        let targets = try JSONDecoder().decode([Probe.Target].self, from: Data("""
        [{"ip":"100.64.0.1","group":"Home","name":"Mac"},
         {"ip":"100.64.0.2","group":"Office","name":"NAS","icon":"externaldrive"}]
        """.utf8))
        precondition(targets[0].icon == nil && targets[1].icon == "externaldrive")

        func sample(_ route: String, url: String = "vnc://100.64.0.2") -> LinkSample {
            LinkSample(id: "test", group: "Office", name: "Mac", route: route, ms: nil, url: URL(string: url))
        }
        for (route, label) in [("本机", "This Mac"), ("未找到", "Not Found"), ("离线", "Offline"),
                               ("超时", "Timed Out"), ("检测失败", "Failed")] {
            let row = sample(route)
            precondition(row.pathLabel == label && !row.isRelay && !row.isGateway)
            precondition(row.isLocal == (route == "本机"))
            precondition(row.isFailure == ["超时", "检测失败"].contains(route))
        }
        precondition(sample("局域网", url: "vnc://100.64.0.2:5901").isGateway)
        precondition(!sample("局域网", url: "vnc://100.64.0.2:5900").isGateway)
        precondition(!sample("局域网", url: "smb://100.64.0.2:445").isGateway)

        let results: [(String, String, Int, String)] = [
            ("DERP(hkg) in 50ms", "HKG中继", 50, "HKG Relay"),
            ("DERP(nyc) in 200ms", "NYC中继", 200, "NYC Relay"),
            ("DERP(sfo) in 1.22s", "旧金山中继", 1220, "SFO Relay"),
            ("peer-relay(192.0.2.5:40000:vni:123) in 112ms", "杭州中继", 112, "Hangzhou Relay"),
            ("peer-relay(192.0.2.51:40000:vni:123) in 111ms", "其他中继", 111, "Peer Relay"),
            ("[2001:db8::5]:51234 in 9ms", "IPv6 直连", 9, "IPv6 Direct"),
            ("172.16.0.2:1234 in 1ms", "局域网", 1, "LAN"),
            ("10.0.0.5:2345 in 801µs", "局域网", 1, "LAN"),
            ("203.0.113.12:1234 in 56ms", "IPv4 直连", 56, "IPv4 Direct")
        ]
        for (line, route, ms, label) in results {
            let text = """
            pong from node (100.64.0.3) via DERP(sfo) in 341ms
            pong from node (100.64.0.3) via \(line)
            direct connection not established
            """
            precondition(Probe.parse(text, relayHost: "192.0.2.5") == (route, ms))
            let row = sample(route)
            precondition(row.pathLabel == label && row.isRelay == label.hasSuffix("Relay"))
            precondition(!row.isFailure && !row.isLocal)
        }
        precondition(Probe.parse("ping timed out", relayHost: nil) == ("超时", nil))
        precondition(Probe.parse("invalid", relayHost: nil) == ("检测失败", nil))
        print("设备状态及路径解析测试通过")
    }
}

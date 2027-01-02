# 内网雷达

在 macOS 13 及以上安装并登录 Tailscale。启动应用，点击菜单栏的网络图标。从当前 Mac 发起检测，每分钟和唤醒后刷新。也可点击「复测」。鼠标停在设备上查看最近八次检测，退出后清空。带箭头的设备可打开屏幕共享或 Finder。

每个在线节点最多探测四次，首次直连即停止，显示最后一次有效响应的路径和往返时间。中继可能随后升级为直连。显示的是本机到目标节点的延迟，不代表转发后的整段屏幕共享体验。内网 IPv4 端点标为局域网，不能据此判断物理距离。应用不会切换出口或改动端口。

## 构建

安装 Xcode 命令行工具。在仓库外创建 Peers.json，填入自己的设备。url 可省略。若配置杭州中继，给其中一条记录添加 relayHost 字段，值为该中继的公网 IPv4 地址。

```json
[
  {"group":"办公室","name":"工作站","ip":"100.64.0.1","url":"vnc://100.64.0.1"},
  {"group":"办公室","name":"文件服务器","ip":"100.64.0.2","url":"smb://100.64.0.2"}
]
```

在本目录执行以下命令。使用新的输出目录，避免覆盖已有安装包。生成的应用包含设备清单，仅供个人使用。构建采用本地签名，未经过 Apple 公证。

```bash
swiftc -swift-version 5 -parse-as-library Probe.swift Tests.swift -o /tmp/link-menu-tests
/tmp/link-menu-tests
bash build.sh "$HOME/Peers.json" "$HOME/Downloads/LinkMenu-build"
cd "$HOME/Downloads/LinkMenu-build"
LinkMenu.app/Contents/MacOS/LinkMenu --preview "$PWD/Preview.png"
open LinkMenu.app
```

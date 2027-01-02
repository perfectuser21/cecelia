# Orbit

在 macOS 13 及以上安装并登录 Tailscale。启动应用，点击菜单栏的轨道图标。从当前 Mac 发起检测，每分钟和唤醒后刷新。也可点击右上角的刷新按钮。鼠标停在设备上查看最近八次检测，退出后清空。带箭头的设备可打开屏幕共享或 Finder。

日常刷新时每个在线节点最多探测四次，首次直连即停止，显示最后一次有效响应的路径和往返时间。中继可能随后升级为直连。显示的是本机到目标节点的延迟，不代表转发后的整段屏幕共享体验。内网 IPv4 端点标为局域网，不能据此判断物理距离。应用不会切换出口或改动端口。

菜单使用 macOS 深色磨砂材质。开启「降低透明度」时使用实色背景。导出预览用静态灰阶背景代替桌面模糊。本机名称显示在顶部，实心圆表示直连或局域网，空心圆表示中继，短横线表示不可用。设备行反映主机连通性，无法判断其运行的服务是否健康。

## 尝试直连

有设备走中继时，点击 Try Direct。应用给这些设备各发起最多 12 次 Tailscale 探测，出现直连就停止，其他设备照常刷新。它不会重启网络服务、调整防火墙或强制选路。如果仍走中继，可以换到手机热点后重试，比较同一台设备在两个网络下的路径。直连时延也会波动。

## 构建

安装 Xcode 命令行工具。在仓库外创建 Peers.json，填入自己的设备。url 和 icon 可省略。icon 支持 mini、studio、laptop、nas、server、brain 和 relay。屏幕转发入口使用 relay，旧清单缺少图标时仍按非标准 VNC 端口推测转发入口。若配置杭州中继，给其中一条记录添加 relayHost 字段，值为该中继的公网 IPv4 地址。

```json
[
  {"group":"OFFICE","name":"Mac Studio","icon":"studio","ip":"100.64.0.1","url":"vnc://100.64.0.1"},
  {"group":"OFFICE","name":"NAS","icon":"nas","ip":"100.64.0.2","url":"smb://100.64.0.2"}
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

## 验证重试与玻璃效果

在构建输出目录运行以下命令。它先刷新一次，再对发现的中继设备执行和 Try Direct 按钮相同的探测，最后将结果导出为图片。

```bash
LinkMenu.app/Contents/MacOS/LinkMenu --preview-retry "$PWD/Retry.png"
```

全直连时按钮置灰，预览不会生成重试记录。有中继时，Last try 只统计本轮尝试的设备。要检查磨砂效果，请打开菜单栏的 Orbit，在不同明暗的窗口前观察弹窗。静态图片不包含桌面内容。

import { join } from 'node:path'

// 只生成用户级 launchd 配置。安装时由操作者明确选择版本及目录。
export function launchAgent({ node, root, out }) {
  const xml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const calendar = [0, 15, 30, 45].map(m =>
    '<dict><key>Minute</key><integer>' + m + '</integer></dict>')
  const args = [node, join(root, 'cli.mjs'), '--out', out, '--desktop']
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>com.cecelia.operations-audit</string>
<key>ProgramArguments</key><array>${args.map(x => '<string>' + xml(x) + '</string>').join('')}</array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin</string></dict>
<key>RunAtLoad</key><true/>
<key>StartCalendarInterval</key><array>${calendar.join('')}</array>
<key>StandardErrorPath</key><string>${xml(join(out, 'service-errors.log'))}</string>
</dict></plist>
`
}

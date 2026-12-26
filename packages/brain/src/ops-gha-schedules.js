import { load } from './lib/yaml-compat.js';

export const GHA_CRON_CMD = `python3 - <<'PY'
import json, subprocess
from pathlib import Path

root = Path.home() / "perfect21"
def git(*args):
    return subprocess.check_output(["git", "-C", root / "cecelia-scan-main", *args]).decode()

tree = git("rev-parse", "--verify", "refs/heads/main:.github/workflows").strip()
files = git("ls-tree", "-z", "--name-only", tree).split(chr(0))
workspace = root / "zenithjoy-workspace" / ".github" / "workflows"
print(json.dumps({
    "cecelia": {name: git("show", tree + ":" + name) for name in files if name.endswith((".yml", ".yaml"))},
    "zenithjoy": {p.name: p.read_text() for p in workspace.iterdir() if p.suffix in (".yml", ".yaml")}
}))
PY`;

function schedules(files) {
  if (!files || !Object.keys(files).length) throw Error('parse_error: 缺失工作流');
  const rows = [];
  for (const [name, text] of Object.entries(files)) {
    const workflow = load(text);
    if (!workflow?.on) throw Error(`parse_error: ${name} 缺少触发器`);
    const rules = workflow.on.schedule ?? [];
    if (!Array.isArray(rules)) throw Error(`parse_error: ${name} 排程格式错误`);
    for (const rule of rules) rows.push([name, rule.cron]);
  }
  return rows;
}

function entries(repo, rules) {
  const labels = new Set();
  const seen = new Set();
  const rows = [];
  for (const [name, value] of rules) {
    if (typeof value !== 'string' || value.trim().split(/\s+/).length !== 5) {
      throw Error(`parse_error: ${name} cron 格式错误`);
    }
    const cron = value.trim().replace(/\s+/g, ' ');
    const file = `${repo}/${name}`;
    const key = `${file} @ ${cron}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ label: labels.has(file) ? key : file, schedule_desc: `cron(UTC): ${cron}`, kind: 'gha_cron' });
    labels.add(file);
  }
  return rows;
}

export function parseGhaCron(out) {
  const source = String(out).trim();
  if (source.startsWith('/')) {
    const legacy = { cecelia: [], zenithjoy: [] };
    for (const line of source.split('\n')) {
      const match = line.match(/\/(cecelia|zenithjoy-workspace)\/\.github\/workflows\/([^:]+):\d+:\s*(?:-\s*)?cron:\s*['"]?([^'"#]+)['"]?/);
      if (!match) throw Error('parse_error: 工作流记录不完整');
      legacy[match[1] === 'cecelia' ? 'cecelia' : 'zenithjoy'].push([match[2], match[3]]);
    }
    return Object.entries(legacy).flatMap(([repo, rules]) => entries(repo, rules));
  }
  const files = JSON.parse(source);
  const primary = entries('cecelia', schedules(files.cecelia));
  if (!primary.length) throw Error('parse_error: 主线排程为空');
  return primary.concat(entries('zenithjoy', schedules(files.zenithjoy)));
}

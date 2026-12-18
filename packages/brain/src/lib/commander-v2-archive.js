/** 仅从冻结宿主读取原始运行文件。旧 status 包装器可能拉起监督进程。 */
import { digest, object, PROTOCOL, requireCommander } from './commander-v2-contract.js';

const probe = `import json, os, stat, sys
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
root = os.open(os.path.expanduser("~/wf-agent-runs"), flags | os.O_DIRECTORY)
run = os.open(sys.argv[1], flags | os.O_DIRECTORY, dir_fd=root)
files = {}
def read(name):
    fd = os.open(name+".json", flags, dir_fd=run)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_size > 4194304:
        raise ValueError("invalid record")
    files[name] = info
    with os.fdopen(fd,"rb") as f:
        return json.loads(f.read(info.st_size))
records = {name:read(name) for name in ("envelope","runtime","events")}
if any(item["type"]=="delivery" for item in records["events"]):
    records["delivery"] = read("delivery")
for name, before in files.items():
    after = os.stat(name+".json",dir_fd=run,follow_symlinks=False)
    if any(getattr(before,k)!=getattr(after,k) for k in ("st_ino","st_size","st_ctime_ns","st_mtime_ns")):
        raise ValueError("record changed")
print(json.dumps(records,ensure_ascii=False))`;

export function archiveCommand(runId) {
  requireCommander(typeof runId === 'string' && /^wfd-[a-f0-9-]+$/.test(runId), 'run_id非法');
  return `python3 -I -B -S -c '${probe}' ${runId}`;
}

export function archivedStatus(envelope, records) {
  const { runtime, events, delivery } = records;
  requireCommander(envelope.protocol === PROTOCOL && envelope.task_id && envelope.attempt && envelope.owner_epoch
    && digest(envelope) === digest(records.envelope), '历史运行信封不符');
  requireCommander(Array.isArray(events) && events.length <= 100000
    && events.every((e,i) => e.seq === i + 1 && ['protocol','run_id','attempt','owner_epoch'].every(k => e[k] === envelope[k])
      && (e.type !== 'delivery' || i === events.length - 1)), '历史反馈身份或顺序不符');
  const terminal = events.at(-1);
  if (terminal?.type === 'delivery') {
    requireCommander(object(delivery) && digest(delivery) === digest(terminal.data), '历史交付原件不符');
  }
  requireCommander(typeof runtime?.execution_stopped === 'boolean', '缺少历史执行状态');
  const stopped = runtime.execution_stopped && runtime.phase === 'awaiting_verify' && terminal?.type === 'delivery';
  return {protocol:PROTOCOL, run_id:envelope.run_id, events, execution_stopped:stopped, archived:true};
}

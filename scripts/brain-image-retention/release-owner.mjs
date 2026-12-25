import { fstatSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';

const LOCK = '/root/cecelia/logs/brain-release.lock';

export function outermostReleaseLockHolder() {
  try {
    const fd = fstatSync(9), path = lstatSync(LOCK);
    if (!path.isFile() || path.nlink !== 1 || realpathSync(LOCK) !== LOCK
        || fd.dev !== path.dev || fd.ino !== path.ino) return null;
    let owner = null;
    for (let pid = process.pid; pid > 0;) {
      const dir = `/proc/${pid}`;
      let held;
      try { held = statSync(`${dir}/fd/9`); }
      catch (error) { if (error.code === 'ENOENT') break; throw error; }
      if (held.dev !== fd.dev || held.ino !== fd.ino
          || !/^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+\S+\s+\S+ 0 EOF$/m.test(readFileSync(`${dir}/fdinfo/9`, 'utf8'))) break;
      const stat = readFileSync(`${dir}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
      if (pid !== process.pid) owner = { pid, start: fields[19], dev: fd.dev, ino: fd.ino };
      pid = Number(fields[1]);
    }
    return owner;
  } catch { return null; }
}

import { join } from 'node:path';
import { writeFileSync } from 'node:fs';

// 仅用于隔离夹具内测试开关，不替代真实进程占用保护回归。
export function useIsolatedProcessSnapshot(fixture) {
  writeFileSync(join(fixture.bin, 'ps'), '#!/bin/sh\nprintf "isolated fixture process\\n"\n', {mode:0o755});
  writeFileSync(join(fixture.bin, 'lsof'), '#!/bin/sh\nprintf "p%s\\0fcwd\\0n%s\\0" "$PPID" "$PWD"\n', {mode:0o755});
}

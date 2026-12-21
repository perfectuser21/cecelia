import { spawn } from 'node:child_process';
import { ftruncateSync, writeSync } from 'node:fs';

if (!process.connected) throw Error('supervisor_ipc_required');
const [mode, bin, ...args] = process.argv.slice(2);
if (mode !== 'plain' && mode !== 'locked') throw Error('guard_mode_required');
const locked = mode === 'locked';
const stdio = ['inherit', 'inherit', 'inherit'];
if (locked) {
  writeSync(4, '0', 0);
  stdio.push(4);
}
const client = spawn(bin, args, { stdio, detached: true });
if (locked && client.pid) writeSync(4, String(client.pid), 0);
function stop() {
  if (!client.pid || client.exitCode !== null || client.signalCode !== null) return;
  try {
    process.kill(-client.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}
process.once('disconnect', stop);
process.once('SIGTERM', stop);
client.once('error', () => {
  process.exitCode = 1;
});
client.once('close', (code) => {
  if (locked) ftruncateSync(4, 0);
  process.exitCode = code ?? 1;
  if (process.connected) process.disconnect();
});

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
let disconnected = false;
function stop(bySupervisor) {
  if (!client.pid || client.exitCode !== null || client.signalCode !== null) return;
  try {
    process.kill(-client.pid, 'SIGKILL');
    disconnected = bySupervisor;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}
process.once('disconnect', () => stop(true));
process.once('SIGTERM', () => stop(false));
client.once('error', () => {
  process.exitCode = 1;
});
client.once('close', (code, signal) => {
  if (locked) ftruncateSync(4, 0);
  // 保留退出码 2 给监督者要求并核实的停机，客户端自身退出不能冒充。
  process.exitCode = disconnected && signal === 'SIGKILL' ? 2 : code === 0 ? 0 : 1;
  if (process.connected) process.disconnect();
});

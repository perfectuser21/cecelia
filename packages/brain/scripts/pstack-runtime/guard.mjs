import { spawn } from 'node:child_process';

if (!process.connected) throw Error('supervisor_ipc_required');
const [bin, ...args] = process.argv.slice(2);
const client = spawn(bin, args, { stdio: ['inherit', 'inherit', 'inherit'], detached: true });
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
  process.exitCode = code ?? 1;
  if (process.connected) process.disconnect();
});

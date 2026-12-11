import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { pathToFileURL } from 'node:url';

async function inputToken() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 512) throw Error('coding_exit_qa_input_invalid');
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Error('coding_exit_qa_input_invalid'); }
  if (!input || Object.keys(input).length !== 1 || !/^[a-f0-9]{64}$/.test(input.token ?? '')) {
    throw Error('coding_exit_qa_input_invalid');
  }
  return input.token;
}

async function main() {
  if (process.argv.length !== 2 || process.cwd() !== '/app' || !existsSync('/.dockerenv')
    || process.env.DB_HOST !== '/run/qa-postgres' || process.env.DB_NAME !== 'coding_exit_qa'
    || process.env.DB_USER !== 'cecelia_qa'
    || Object.values(networkInterfaces()).flat().some(address => !address.internal)) {
    throw Error('coding_exit_qa_boundary_invalid');
  }
  process.env.KERNEL_FLEET_BRIDGE_TOKEN = await inputToken();
  process.env.DB_PORT = '5432';
  process.env.DB_PASSWORD = '';
  process.env.PGOPTIONS = '-c search_path=public';
  process.env.NODE_ENV = 'test';
  const { default: pool } = await import(pathToFileURL('/app/src/db.js'));
  try {
    const { directory } = await import(pathToFileURL('/app/src/execution-directory/directory.js'));
    await directory.refresh({ pool });
    const scheduler = await import(pathToFileURL('/app/src/scheduler-jobs.js'));
    const jobs = scheduler.COMPLETION_JOBS.filter(job => job.name === 'toonflow-coding-exit-reaper');
    if (jobs.length > 1) throw Error('coding_exit_qa_duplicate_job');
    const results = await scheduler.runSchedulerJobsOnce(pool, jobs);
    if (results.some(result => !result.ok)) throw Error('coding_exit_qa_scheduler_failed');
  } finally {
    delete process.env.KERNEL_FLEET_BRIDGE_TOKEN;
    await pool.end();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });

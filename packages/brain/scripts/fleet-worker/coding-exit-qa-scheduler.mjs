import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { pathToFileURL } from 'node:url';

export async function readSchedulerSecrets(stream = process.stdin) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > 512) throw Error('coding_exit_qa_input_invalid');
    chunks.push(chunk);
  }
  let input;
  const encoded = Buffer.concat(chunks).toString('utf8');
  try { input = JSON.parse(encoded); }
  catch { throw Error('coding_exit_qa_input_invalid'); }
  if (!input || Object.keys(input).sort().join(',') !== 'db_password,token'
    || JSON.stringify(input) !== encoded
    || !/^[a-f0-9]{64}$/.test(input.token ?? '')
    || !/^[a-f0-9]{64}$/.test(input.db_password ?? '')
    || input.token === input.db_password) {
    throw Error('coding_exit_qa_input_invalid');
  }
  return input;
}

async function main() {
  if (process.argv.length !== 2 || process.cwd() !== '/app' || !existsSync('/.dockerenv')
    || process.env.DB_HOST !== '/run/qa-postgres' || process.env.DB_NAME !== 'coding_exit_qa'
    || process.env.DB_USER !== 'cecelia_qa_scheduler'
    || Object.values(networkInterfaces()).flat().some(address => !address.internal)) {
    throw Error('coding_exit_qa_boundary_invalid');
  }
  const { token, db_password: password } = await readSchedulerSecrets();
  process.env.KERNEL_FLEET_BRIDGE_TOKEN = token;
  process.env.DB_PORT = '5432';
  process.env.DB_PASSWORD = password;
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
    delete process.env.DB_PASSWORD;
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const allowed = new Set(['coding_exit_qa_boundary_invalid', 'coding_exit_qa_input_invalid',
      'coding_exit_qa_duplicate_job', 'coding_exit_qa_scheduler_failed']);
    console.error(allowed.has(error.message) ? error.message : 'coding_exit_qa_scheduler_failed');
    process.exitCode = 1;
  });
}

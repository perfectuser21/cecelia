import pg from 'pg';
import {databaseConfig,ownerKey} from './runtime-support.mjs';

// 调用方为同一 run ID 固定运行目录。原生启动器的独占 workflow-agent 目录防止结果未知后重放。
export async function withDelegatedRunOwnership(
  {runId,databaseUrl,signal,execute},
  {createClient=config=>new pg.Client(config),heartbeatMs=2000}={},
) {
  if (signal?.aborted) throw Error('workflow_run_aborted');
  const client=createClient(databaseConfig(databaseUrl,{applicationName:`commander-owner-${runId}`}));
  const lifetime=new AbortController();
  let held=false;
  let closing=false;
  let heartbeat;
  let probe;
  const revoke=()=>{ if (!closing) lifetime.abort(Error('workflow_run_ownership_lost')); };
  const cancel=()=>lifetime.abort(Error('workflow_run_aborted'));
  client.on('error',revoke);
  client.on('end',revoke);
  signal?.addEventListener('abort',cancel,{once:true});
  if (signal?.aborted) cancel();

  function requireOwnership() {
    lifetime.signal.throwIfAborted();
    if (!held || closing) throw Error('workflow_run_ownership_lost');
  }

  async function assertOwnership() {
    requireOwnership();
    probe ??= client.query('SELECT 1').catch(revoke).finally(()=>{ probe=undefined; });
    await probe;
    requireOwnership();
  }

  try {
    try {
      await client.connect();
      lifetime.signal.throwIfAborted();
      const result=await client.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired',[ownerKey(runId)]);
      held=result.rows[0]?.acquired===true;
    } catch {
      revoke();
    }
    lifetime.signal.throwIfAborted();
    if (!held) throw Error('workflow_run_already_owned');

    heartbeat=setInterval(()=>{ void assertOwnership().catch(revoke); },heartbeatMs);
    const result=await execute({signal:lifetime.signal,assertOwnership});
    await assertOwnership();
    return result;
  } catch (error) {
    lifetime.signal.throwIfAborted();
    throw error;
  } finally {
    // execute 必须等待主 Agent 与全部在途工具完成收尾。
    closing=true;
    clearInterval(heartbeat);
    signal?.removeEventListener('abort',cancel);
    try { await client.end(); }
    finally {
      client.removeListener('error',revoke);
      client.removeListener('end',revoke);
    }
  }
}

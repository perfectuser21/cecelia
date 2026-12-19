import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import {ownerKey,databaseConfig} from '../runtime-support.mjs';
import {withDelegatedRunOwnership} from '../delegated-run-ownership.mjs';

const tryLock='SELECT pg_try_advisory_lock($1::bigint) AS acquired';
const tick='SELECT 1';
const databaseUrl='postgresql://unreachable.example/ownership_test';

function sessionFixture() {
  const holders=new Map();
  const clients=[];
  class Session extends EventEmitter {
    queries=[];
    connected=false;
    ended=false;
    async connect() { this.connected=true; }
    async query(sql,values) {
      assert(this.connected && !this.ended);
      this.queries.push({sql,values});
      if (sql===tick) {
        if (this.failProbe) throw Error('socket unusable');
        return {rows:[{'?column?':1}]};
      }
      assert.equal(sql,tryLock);
      const [key]=values;
      if (holders.has(key)) return {rows:[{acquired:false}]};
      holders.set(key,this);
      this.key=key;
      this.afterClaim?.();
      return {rows:[{acquired:true}]};
    }
    async end() {
      this.ended=true;
      if (holders.get(this.key)===this) holders.delete(this.key);
      this.emit('end');
    }
  }
  function createClient() {
    const client=new Session();
    clients.push(client);
    return client;
  }
  return {createClient,clients,holders};
}

test('the independent session shares the current host lock and rejects a competing launch',async () => {
  const fixture=sessionFixture();
  const runId=randomUUID();
  const started=Promise.withResolvers();
  const complete=Promise.withResolvers();
  let starts=0;
  const first=withDelegatedRunOwnership({runId,databaseUrl,execute:async ({signal,assertOwnership}) => {
    starts++;
    assert.equal(signal.aborted,false);
    assert.equal(fixture.holders.get(ownerKey(runId)),fixture.clients[0]);
    await assertOwnership();
    started.resolve();
    return await complete.promise;
  }},fixture);
  await started.promise;
  await assert.rejects(withDelegatedRunOwnership({runId,databaseUrl,execute:()=>{starts++;}},fixture),
    /workflow_run_already_owned/);
  assert.equal(fixture.clients[1].ended,true);
  assert.equal(fixture.clients[0].ended,false);
  complete.resolve('evidence');
  assert.equal(await first,'evidence');
  assert.equal(starts,1);
  assert.equal(fixture.clients[0].ended,true);
  assert.equal(fixture.holders.size,0);
  assert.deepEqual(fixture.clients[0].queries[0],{sql:tryLock,values:[ownerKey(runId)]});
});

test('session loss synchronously revokes authority and awaits execution cleanup',async () => {
  const fixture=sessionFixture();
  const started=Promise.withResolvers();
  const drain=Promise.withResolvers();
  let starts=0;
  let closed=false;
  const first=withDelegatedRunOwnership({runId:randomUUID(),databaseUrl,execute:async ({signal,assertOwnership}) => {
    starts++;
    const aborted=once(signal,'abort');
    started.resolve({signal,assertOwnership});
    await aborted;
    await drain.promise;
    closed=true;
    return 'misleading success';
  }},fixture);
  const done=assert.rejects(first,/workflow_run_ownership_lost/);
  const {signal,assertOwnership}=await started.promise;
  fixture.clients[0].emit('error',Error('server terminated connection'));
  assert.equal(signal.aborted,true);
  await assert.rejects(assertOwnership(),/workflow_run_ownership_lost/);
  assert.equal(fixture.clients[0].ended,false);
  assert.equal(closed,false);
  drain.resolve();
  await done;
  assert.equal(closed,true);
  assert.equal(starts,1);
  assert.equal(fixture.clients[0].ended,true);
});

test('transport lost during lock acquisition never launches the parent',async () => {
  const fixture=sessionFixture();
  function createClient() {
    const client=fixture.createClient();
    client.afterClaim=()=>client.emit('end');
    return client;
  }
  await assert.rejects(withDelegatedRunOwnership({runId:randomUUID(),databaseUrl,execute:assert.fail},
    {createClient}),/workflow_run_ownership_lost/);
  assert.equal(fixture.clients[0].ended,true);
});

test('a tool-side liveness probe fails closed',async () => {
  const fixture=sessionFixture();
  await assert.rejects(withDelegatedRunOwnership({runId:randomUUID(),databaseUrl,execute:async ({signal,assertOwnership})=>{
    assert.equal(signal.aborted,false);
    fixture.clients[0].failProbe=true;
    await assert.rejects(assertOwnership(),/workflow_run_ownership_lost/);
    assert.equal(signal.aborted,true);
  }},fixture),/workflow_run_ownership_lost/);
});

test('an idle heartbeating parent detects a silent transport failure without a tool call', {timeout:2000},async () => {
  const fixture=sessionFixture();
  const work=withDelegatedRunOwnership({runId:randomUUID(),databaseUrl,execute:async ({signal})=>{
    const aborted=once(signal,'abort');
    fixture.clients[0].failProbe=true;
    await aborted;
    assert.equal(signal.aborted,true);
  }},{...fixture,heartbeatMs:5});
  await assert.rejects(work,/workflow_run_ownership_lost/);
  assert.equal(fixture.clients[0].ended,true);
});

test('caller cancellation drains execution while the database session still owns the run',async () => {
  const fixture=sessionFixture();
  const runId=randomUUID();
  const caller=new AbortController();
  const started=Promise.withResolvers();
  const drain=Promise.withResolvers();
  const run=withDelegatedRunOwnership({runId,databaseUrl,signal:caller.signal,execute:async ({signal}) => {
    const aborted=once(signal,'abort');
    started.resolve();
    await aborted;
    await drain.promise;
  }},fixture);
  const done=assert.rejects(run,/workflow_run_aborted/);
  await started.promise;
  caller.abort();
  assert.equal(fixture.holders.get(ownerKey(runId)),fixture.clients[0]);
  await assert.rejects(withDelegatedRunOwnership({runId,databaseUrl,execute:assert.fail},fixture),
    /workflow_run_already_owned/);
  drain.resolve();
  await done;
  assert.equal(fixture.holders.has(ownerKey(runId)),false);
});

test('optional PostgreSQL scratch probe verifies contention and server-side termination',
  {skip:!process.env.DELEGATED_OWNERSHIP_TEST_DATABASE_URL,timeout:12000},async () => {
    const runId=randomUUID();
    const url=process.env.DELEGATED_OWNERSHIP_TEST_DATABASE_URL;
    const target=new URL(url);
    assert.equal(target.pathname,'/cecelia_scratch');
    assert(['localhost','127.0.0.1','[::1]'].includes(target.hostname));
    assert([null,'/tmp','/var/run/postgresql','localhost','127.0.0.1','::1'].includes(target.searchParams.get('host')));
    const observer=new pg.Client(databaseConfig(url));
    const started=Promise.withResolvers();
    const drain=Promise.withResolvers();
    await observer.connect();
    try {
      const {database}=(await observer.query('SELECT current_database() AS database')).rows[0];
      assert.equal(database,'cecelia_scratch');
      const caller=new AbortController();
      const run=withDelegatedRunOwnership({runId,databaseUrl:url,signal:caller.signal,execute:async ({signal})=>{
        const aborted=once(signal,'abort');
        started.resolve(signal);
        await aborted;
        await drain.promise;
      }});
      const done=assert.rejects(run,/workflow_run_ownership_lost/);
      try {
        const signal=await Promise.race([started.promise,done]);
        assert(signal instanceof AbortSignal);
        const lock=(await observer.query(tryLock,[ownerKey(runId)])).rows[0];
        assert.equal(lock.acquired,false);
        await assert.rejects(withDelegatedRunOwnership({runId,databaseUrl:url,execute:assert.fail}),/workflow_run_already_owned/);
        const owner=(await observer.query(
          'SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND pid <> pg_backend_pid()',[`commander-owner-${runId}`])).rows;
        assert.equal(owner.length,1);
        const aborted=once(signal,'abort');
        assert.equal((await observer.query('SELECT pg_terminate_backend($1) AS terminated',[owner[0].pid])).rows[0].terminated,true);
        await aborted;
        assert.equal(signal.aborted,true);
      } finally {
        caller.abort();
        drain.resolve();
        await done;
      }
    } finally {
      await observer.end();
    }
  });

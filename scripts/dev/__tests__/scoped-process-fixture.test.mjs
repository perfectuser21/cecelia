import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { nativeWorktreeFixture } from './fixtures/native-worktree-fixture.mjs';
import { useIsolatedProcessSnapshot } from './fixtures/scoped-process-fixture.mjs';

test('隔离进程快照下，真实每日入口仅接受精确启用值', t => {
  const f = nativeWorktreeFixture({cecelia:true}); t.after(f.dispose);
  const branch = 'cp-fixture-toggle', id = '23deac75-d0a4-4e65-8399-869726d70a90';
  const tree = join(f.home,'worktrees/cecelia',branch), repo = 'perfectuser21/cecelia';
  f.git('remote','add','origin',`https://github.com/${repo}.git`);
  f.git('worktree','add','-qb',branch,tree); f.git('-C',tree,'commit','--allow-empty','-qm','candidate');
  f.git('merge','--ff-only',branch);
  const head = f.git('-C',tree,'rev-parse','HEAD'), url = `https://github.com/${repo}/pull/42`;
  const identity = {task_id:id,repo,pr_number:42,pr_url:url,head_sha:head};
  const task = {id,status:'completed',payload:{repo:'cecelia',branch},result:{merged:true,pr_url:url,pr_state:'MERGED',
    ship_candidate:{...identity,branch,pr_state:'OPEN',merged:false},ship_terminal:{...identity,merge_sha:head,pr_state:'MERGED',pending_criteria:[]},handoff:{task_id:id,verdict:'PASS',not_done:[]}}};
  const pr = {number:42,html_url:url,merged:true,merged_at:'2020-01-01T00:00:00Z',merge_commit_sha:head,
    head:{ref:branch,sha:head,repo:{full_name:repo}},base:{ref:'main',repo:{full_name:repo}}};
  writeFileSync(join(tree,`.dev-mode.${branch}`),`dev\nbranch: ${branch}\ntask_id: ${id}\n`);
  writeFileSync(join(f.bin,'curl'),`#!/bin/sh\nprintf '%s\\n' "$TASK"\n`,{mode:0o755});
  writeFileSync(join(f.bin,'gh'),`#!/bin/sh\ncase "$*" in *pulls/42*) printf '%s\\n' "$PR";; *'state,mergedAt,number'*) printf '%s\\n' '{"state":"MERGED","mergedAt":"2020-01-01T00:00:00Z","number":42}';; *) printf '42\\n';; esac\n`,{mode:0o755});
  useIsolatedProcessSnapshot(f);
  const entry = fileURLToPath(new URL('../../ops/cecelia-worktrees.sh', import.meta.url));
  const run = value => f.run('bash',[entry],{CECELIA_WORKTREE_APPLY:value,CLEANUP_LOCK_DIR:join(f.base,'lock'),TASK:JSON.stringify(task),PR:JSON.stringify(pr)});
  for (const value of ['true','01']) {
    const result=run(value); assert.equal(result.status,0,result.stderr); assert.match(result.stdout,/would-remove/); assert.ok(existsSync(tree));
  }
  const allowed=run('1'); assert.equal(allowed.status,0,allowed.stderr); assert.match(allowed.stdout,/"removed"/); assert.equal(existsSync(tree),false);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import author from './qa-author-contract.cjs';
import { createPotetoQaCaseRegistry } from './poteto-qa-cases.mjs';
import { registrationRequest } from './poteto-qa-registrar-service.mjs';
import { registerReviewedCases, reviewSchema } from './poteto-qa-registrar.mjs';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { expect, it } from 'vitest';
import { createPotetoQaProbe } from './poteto-qa-probe.mjs';
import { replayReviewedCases } from './poteto-qa-registrar-replay.mjs';

const repo = 'perfectuser21/cecelia';
const criterion = '隔离 PostgreSQL 可执行 SQL';
const image = 'sha256:4947eb7a72f5e413ad9fa8b78af3f8a11235d3e3474b9aae348f6f45e5c7610b';
const binding = {
  repo, task_id: randomUUID(), author_run_id: randomUUID(), base: 'b'.repeat(40), head: 'a'.repeat(40),
  criteria: [criterion], proposals: [{ criterion, assertion: { kind: 'node_behavior', profile: 'postgres-1g',
    source: "require('node:child_process').execFileSync('psql',['-X','-c','SELECT 1'])" } }],
};

function replay(change, review = binding) {
  const manifest = { schema_version: 'poteto-qa-cases/v3', repo, image: 'sha256:'+'c'.repeat(64),
    repository: '/var/lib/cecelia/repository/cecelia.git', cases: [{ id: 'legacy', criterion: 'legacy', argv: ['node'], fixture: '/fixture', fixture_sha256: 'c'.repeat(64) }], registrations: [] };
  return replayReviewedCases(review, { readManifest: () => manifest, probeFactory: options => async input => {
    const exit = input.revision === review.base ? 1 : 0;
    let created = 0;
    const probe = createPotetoQaProbe({ ...options, command: async (_, args) => {
      if (args[2] === 'remote') return { code: 0, stdout: 'https://github.com/'+repo+'.git' };
      if (args[0] === 'inspect') return { code: 0, stdout: JSON.stringify({ Status: 'exited', ExitCode: exit }) };
      if (args[0] === 'create') {
        const pg = input.criteria[created++].criterion === criterion;
        const memory = pg ? '1g' : '512m';
        expect(args).toEqual(expect.arrayContaining([pg ? image : manifest.image, `--memory=${memory}`, `--memory-swap=${memory}`]));
      }
      return { code: 0 };
    }, streamArchive: async () => ({ code: exit, sourceCode: 0 }) });
    const result = await probe(input);
    const observation = result.observations.find(item => item.criterion === criterion);
    for (const other of result.observations.filter(item => item !== observation)) {
      expect(JSON.parse(other.bytes)).not.toHaveProperty('runtime');
    }
    const bytes = JSON.parse(observation.bytes);
    expect(bytes.runtime).toEqual({ profile:'postgres-1g', image, memory:'1g' });
    change?.(bytes, exit);
    observation.bytes = Buffer.from(JSON.stringify(bytes));
    return result;
  } });
}

it('登记回放在两个快照都读回固定 PostgreSQL 镜像和资源', async () => {
  expect(await replay()).toMatchObject([{ criterion, base_exit: 1, head_exit: 0 }]);
});
it.each(['image','memory','profile','missing'])('用例摘要未变也拒绝不匹配的环境证据 %s',async key => {
  for (const side of [0,1]) {
    await expect(replay((bytes, exit) => {
      if (side !== exit) return;
      if (key === 'missing') delete bytes.runtime;
      else bytes.runtime[key] = 'wrong';
    })).rejects.toThrow('qa_registrar_observation_invalid');
  }
});

function reviewedBatch() {
  const { task_id:id, base, head } = binding;
  const branch = 'cp-mixed-replay', pr = 42, actor = 'test-owner';
  const ordinary = { criterion:'配置已生效', assertion:{ kind:'json_scalar', path:'config.json', pointer:['ready'], equals:true } };
  const proposals = [ordinary, ...binding.proposals];
  const criteria = proposals.map(p => p.criterion);
  const parent = { id, claimed_by:actor, status:'in_progress', task_type:'dev', executor_kind:'headed-session',
    payload:{ repo:'cecelia', work_kind:'coding_mutation', headed_manual:'true', routing_receipt_id:randomUUID(), branch, base_sha:base },
    result:{ coding_pathway_selection:{ acceptance:criteria },
      ship_candidate:{ task_id:id, actor, repo, pr_number:pr, pr_url:`https://github.com/${repo}/pull/${pr}`, head_sha:head, pr_state:'OPEN', merged:false },
      coding_pathway_qa_failure:{ code:'CODING_MERGE_INDEPENDENT_CASE_MISSING', exit_code:78, repo, pr, base, head,
        development_run_id:null, run_id:randomUUID(), criteria_sha256:author.criteriaDigest(criteria) } } };
  const live = author.authorBinding(parent);
  const child = { id:live.author_task_id, parent_task_id:id, status:'in_progress', executor_kind:'external-worker',
    task_type:'codex_test_gen', claimed_by:author.OWNER, payload:{ registered_qa_author:live } };
  const ledger = { readTask:key => key === id ? parent : child, readPullRequest:() => ({
    repo, pr, base, head, state:'OPEN', merged:false, base_ref:'refs/heads/main', head_ref:branch }) };
  const bytes = Buffer.from(JSON.stringify({ ...live, schema_version:reviewSchema, author_run_id:author.authorRunId(parent,live,0),
    author_thread_id:randomUUID(), review_thread_id:randomUUID(), proposals }));
  const { privateKey, publicKey:key } = generateKeyPairSync('ed25519');
  return { key, ledger, envelope:{ body:bytes.toString('base64url'), signature:sign(null,bytes,privateKey).toString('base64url') } };
}

it('混合复核批次先核实全部回放再写入，读回时只有 PostgreSQL 用例绑定数据库环境', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'mixed-qa-'));
  try {
    const registry = createPotetoQaCaseRegistry({ root:path.join(root,'registry'), ownerUid:process.getuid(),
      readerGid:process.getgid(), protectParents:false });
    const batch = reviewedBatch();
    const submit = change => registerReviewedCases({ ...batch, replay:review => replay(change,review), save:entry => {
      const fixture = path.join(root,entry.case.id);
      fs.writeFileSync(fixture,entry.case.fixtureBytes,{mode:0o600,flag:'wx'});
      return registry.register(registrationRequest(entry,fixture));
    } });
    await expect(submit(bytes => { delete bytes.runtime; })).rejects.toThrow('qa_registrar_observation_invalid');
    for (const code of [0,1]) {
      await expect(submit(bytes => { bytes.exit_code = code; })).rejects.toThrow('qa_registrar_replay_failed');
    }
    expect(fs.readdirSync(root)).toEqual([]);
    const result = await submit();
    expect(result.registrations).toHaveLength(2);
    for (const registration of result.registrations) {
      const saved = registry.read({ repo,task_id:binding.task_id,candidate_revision:binding.head,criterion:registration.criterion });
      expect(saved.registration).toEqual({ repo, task_id:binding.task_id, candidate_revision:binding.head, ...registration });
      if (registration.criterion === criterion) expect(saved.case.runtime).toEqual({ profile:'postgres-1g',image });
      else expect(saved.case).not.toHaveProperty('runtime');
    }
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

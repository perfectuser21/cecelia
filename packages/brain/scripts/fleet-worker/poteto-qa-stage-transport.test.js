import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { expect, it } from 'vitest';
import { codingStageReceipt } from '../../src/routes/__tests__/helpers/coding-pathway-receipt.js';
import authority from './qa-author-contract.cjs';
import { liveQaStageContext } from './poteto-qa-issuer.mjs';
import { digest } from './poteto-qa-registrar.mjs';
import { scopedRegistrarSubmission } from './poteto-qa-launch.mjs';
import * as registrar from './poteto-qa-registrar-service.mjs';
const { createRegistrarHandler, createRegistrarRouteGuard, createStageRegistration } = registrar;
import { createPotetoQaStageStore, stageReviewSchema } from './poteto-qa-stage-store.mjs';
import { submitStageApproval } from './poteto-qa-stage-submit.mjs';

async function withRegistrar(registerCases, registerStage, test) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-stage-socket-'));
  const socketPath = path.join(dir, 'qa.sock');
  const server = http.createServer(createRegistrarHandler(registerCases, registerStage));
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    await test(socketPath);
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function post(socketPath, route, input) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: route, method: 'POST' }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) });
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.end(JSON.stringify(input));
  });
}

function routeFixture(identity, timestamp, { scoped = true, operations = ['/v1/stage'] } = {}) {
  const root = '/usr/local/libexec/cecelia/poteto-qa-releases';
  const registrarRevision = 'f'.repeat(40);
  const releaseRoot = path.join(root, registrarRevision);
  const launcherRelease = path.join(root, scoped ? 'decision-' + randomUUID() + '-limited' : registrarRevision, 'launcher');
  const launcher = path.join(launcherRelease, 'run-poteto-qa');
  const launcherBytes = Buffer.from('trusted wrapper');
  const issuerBytes = Buffer.from('trusted issuer');
  const issuerPath = path.join(releaseRoot, 'staging', 'issuer.json');
  const activePath = '/usr/local/etc/cecelia/poteto-qa-launcher.json';
  const scopePath = '/usr/local/etc/cecelia/poteto-qa-registrar-scope.json';
  const profile = { release: launcherRelease, launcher, sha256: digest(launcherBytes),
    artifacts: { 'run-poteto-qa': digest(launcherBytes) } };
  const { repo, task_id, pr, base, head } = identity;
  const scope = { schema_version: 'poteto-qa-registrar-scope/v1', registrar_revision: registrarRevision,
    launcher_release: launcherRelease, launcher_sha256: digest(launcherBytes), issuer_sha256: digest(issuerBytes),
    operations, repo, task_id, pr, base, head, not_before: new Date(timestamp - 10000).toISOString(),
    expires_at: new Date(timestamp + 10000).toISOString() };
  const files = new Map([[launcher, launcherBytes], [issuerPath, issuerBytes]]);
  const set = (file, entry) => files.set(file, Buffer.from(JSON.stringify(entry)));
  set(activePath, profile);
  if (scoped) set(scopePath, scope);
  const readProtected = file => {
    if (!files.has(file)) throw Error('not protected');
    return files.get(file);
  };
  const guard = createRegistrarRouteGuard({ releaseRoot, activePath, scopePath, issuerPath,
    issuerSha256: digest(issuerBytes), readProtected, readIssuer: readProtected, now: () => timestamp });
  return { guard, files, profile, scope, set, activePath, scopePath, issuerPath };
}

it('限定路由只接受当前受保护的发行、签发器、操作、身份和有效窗口', () => {
  const identity = { repo: 'perfectuser21/cecelia', task_id: randomUUID(), pr: 7231,
    base: 'a'.repeat(40), head: 'b'.repeat(40) };
  const now = Date.now();
  const fixture = routeFixture(identity, now);
  const { guard, files, profile, scope, set, activePath, scopePath, issuerPath } = fixture;
  const stage = binding => guard('/v1/stage', binding);
  expect(() => stage(identity)).not.toThrow();
  expect(() => guard('/v1/register', identity)).toThrow('qa_registrar_scope_denied');
  for (const [key, value] of Object.entries({ repo: 'perfectuser21/other', task_id: randomUUID(), pr: 7232,
    base: 'c'.repeat(40), head: 'd'.repeat(40) })) {
    expect(() => stage({ ...identity, [key]: value })).toThrow('qa_registrar_scope_denied');
  }
  const invalidScopes = [
    { registrar_revision: '2'.repeat(40) }, { launcher_release: profile.release + '/..' },
    { issuer_sha256: '3'.repeat(64) }, { launcher_sha256: '4'.repeat(64) },
    { not_before: new Date(now + 1).toISOString() }, { not_before: new Date(now - 86400000).toISOString() },
    { expires_at: new Date(now).toISOString() }, { expires_at: new Date(now + 10000).toISOString().slice(0, -1) },
    { operation: '/v1/stage' }, { operations: ['/v1/stage', '/v1/stage'] }, { operations: ['/v1/other'] },
  ];
  for (const fields of invalidScopes) {
    set(scopePath, { ...scope, ...fields });
    expect(() => stage(identity)).toThrow('qa_registrar_maintenance');
  }
  files.delete(scopePath);
  expect(() => stage(identity)).toThrow('qa_registrar_maintenance');
  set(scopePath, scope);
  for (const field of ['launcher', 'sha256']) {
    set(activePath, { ...profile, [field]: 'wrong' });
    expect(() => stage(identity)).toThrow('qa_registrar_maintenance');
  }
  const foreignRelease = profile.release.replace(/decision-[^/]+/, '7'.repeat(40));
  set(activePath, { ...profile, release: foreignRelease, launcher: path.join(foreignRelease, 'run-poteto-qa') });
  set(scopePath, { ...scope, launcher_release: foreignRelease });
  files.set(path.join(foreignRelease, 'run-poteto-qa'), files.get(profile.launcher));
  expect(() => stage(identity)).toThrow('qa_registrar_maintenance');
  set(activePath, profile);
  set(scopePath, scope);
  for (const file of [profile.launcher, issuerPath]) {
    const original = files.get(file);
    files.set(file, Buffer.from('changed bytes'));
    expect(() => stage(identity)).toThrow('qa_registrar_maintenance');
    files.delete(file);
    expect(() => stage(identity)).toThrow('qa_registrar_maintenance');
    files.set(file, original);
  }
  expect(() => stage(identity)).not.toThrow();
  const approved = { ...scope, schema_version: 'poteto-qa-registrar-scope/v2', brain_image: 'sha256:' + 'c'.repeat(64) };
  set(scopePath, approved);
  expect(stage(identity)).toBe(approved.brain_image);
  for (const brain_image of ['cecelia:latest', { path: '/app' }, null]) {
    set(scopePath, { ...approved, brain_image });
    expect(() => stage(identity)).toThrow('qa_registrar_maintenance');
  }
});

it('专用 registrar 和将请求绑定到它的客户端使用独立 Unix socket，保留现役监听器', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-reg-'));
  try {
    await withRegistrar(input => ({ lane: 'incumbent', input }), undefined, async incumbent => {
      const dedicated = path.join(root, 'decision.sock');
      const server = await registrar.listenRegistrar({
        socketPath: dedicated, registerCases: input => ({ lane: 'scoped', input }), scoped: true,
        protectSocket: () => {}, setSocketPermissions: () => {},
      });
      try {
        await expect(post(incumbent, '/v1/register', { body: 'incumbent' }))
          .resolves.toEqual({ status: 200, body: { lane: 'incumbent', input: { body: 'incumbent' } } });
        await expect(post(dedicated, '/v1/register', { body: 'scoped' }))
          .resolves.toEqual({ status: 200, body: { lane: 'scoped', input: { body: 'scoped' } } });
        await expect(registrar.listenRegistrar({ socketPath: dedicated, scoped: true, protectSocket: () => {} }))
          .rejects.toThrow('qa_registrar_socket_conflict');
      } finally { await new Promise(resolve => server.close(resolve)); }
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('专用作者和最终验收固定同一 scope、旧 issuer 与候选 probe', async () => {
  const socketDirectory = fs.mkdtempSync('/tmp/qa-ri-');
  const now = Date.now();
  const instanceId = randomUUID();
  const identity = { repo: 'perfectuser21/cecelia', pr: 7231, task_id: randomUUID(),
    base: 'a'.repeat(40), head: 'b'.repeat(40) };
  const pin = { ...identity, phase: 'case-author' };
  const fixture = routeFixture(identity, now, { operations: ['/v1/register', '/v1/stage', '/v1/verify'] });
  const { files, set, scope, profile } = fixture;
  const releases = '/usr/local/libexec/cecelia/poteto-qa-releases';
  const releaseRoot = path.join(releases, scope.registrar_revision);
  const oldRevision = 'e'.repeat(40);
  const issuerRoot = path.join(releases, oldRevision);
  const oldIssuerPath = path.join(issuerRoot, 'staging', 'issuer.json');
  const decisionRoot = path.join(releases, 'decision-' + instanceId + '-limited');
  const copyPath = path.join(decisionRoot, 'staging', 'issuer.json');
  const launcherRelease = path.join(decisionRoot, 'launcher');
  const launcher = path.join(launcherRelease, 'run-poteto-qa');
  const probeProfile = path.join(releaseRoot, 'staging', 'probe.json');
  const configPrefix = '/usr/local/etc/cecelia/poteto-qa-registrar-' + instanceId;
  const oldIssuer = { actor: 'independent-worker', probe_profile: path.join(issuerRoot, 'staging/probe.json'),
    signing_key_file: '/protected/existing-key.pem', brain_token_file: '/protected/existing-token' };
  const copy = { ...oldIssuer, probe_profile: probeProfile };
  const probe = Buffer.from('fixed candidate probe profile');
  files.set(probeProfile, probe);
  files.set(path.join(issuerRoot, 'SOURCE_REVISION'), Buffer.from(oldRevision));
  files.set(path.join(releaseRoot, 'SOURCE_REVISION'), Buffer.from(scope.registrar_revision));
  files.set(launcher, files.get(profile.launcher));
  set(oldIssuerPath, oldIssuer);
  set(copyPath, copy);
  const descriptor = { schema_version: 'poteto-qa-registrar-instance/v1',
    registrar_revision: scope.registrar_revision, issuer_revision: oldRevision,
    issuer_sha256: digest(files.get(oldIssuerPath)), probe_profile_sha256: digest(probe) };
  set(configPrefix + '.json', descriptor);
  set(configPrefix + '-launcher.json', { ...profile, release: launcherRelease, launcher });
  set(configPrefix + '-scope.json', { ...scope, launcher_release: launcherRelease,
    issuer_sha256: descriptor.issuer_sha256 });
  const read = file => {
    if (!files.has(file)) throw Error('not protected');
    return files.get(file);
  };
  const options = { releaseRoot, readProtected: read, readIssuer: read, now: () => now, socketDirectory };
  expect(() => registrar.registrarInstanceArgument(['--registrar-instance', '../other.sock'])).toThrow();
  const capture = registrar.loadScopedRegistrar(instanceId, releaseRoot, options);
  expect(capture.captureDirectory).toBeUndefined();
  set(configPrefix + '.json', { ...descriptor, capture_replay_envelope: true });
  expect(registrar.loadScopedRegistrar(instanceId, releaseRoot, options).captureDirectory).toBe(
    path.join(socketDirectory, 'poteto-qa-registrar-' + instanceId + '-capture'));
  for (const invalid of [false, '/shared/path', { path: '/shared/path' }]) {
    set(configPrefix + '.json', { ...descriptor, capture_replay_envelope: invalid });
    expect(() => registrar.loadScopedRegistrar(instanceId, releaseRoot, options)).toThrow('qa_registrar_instance_invalid');
  }
  set(configPrefix + '.json', descriptor);
  expect(() => registrar.registrarInstanceArgument(['--purge-replay-envelope', '../../outside'], '--purge-replay-envelope'))
    .toThrow('qa_registrar_instance_invalid');
  const instance = registrar.loadScopedRegistrar(instanceId, releaseRoot, options);
  const client = scopedRegistrarSubmission(instanceId, pin, copyPath, options);
  const verifier = scopedRegistrarSubmission(instanceId, identity, copyPath, options);
  expect(() => verifier.verify()).not.toThrow();
  const server = await registrar.listenRegistrar({
    socketPath: instance.socketPath, scoped: true, protectSocket: () => {}, setSocketPermissions: () => {},
    registerCases: input => ({ lane: 'dedicated', input }),
    registerStage: input => ({ receipt_sha256: digest(Buffer.from(input.body, 'base64url')) }),
  });
  try {
    const raw = Buffer.from('{}');
    const envelope = { body: raw.toString('base64url'), signature: 'x'.repeat(86) };
    await expect(client.register(envelope)).resolves.toEqual({ lane: 'dedicated', input: envelope });
    await expect(client.registerStage(envelope)).resolves.toEqual({ receipt_sha256: digest(raw) });
    expect(() => scopedRegistrarSubmission(instanceId, { ...pin, head: 'c'.repeat(40) }, copyPath, options))
      .toThrow('qa_registrar_scope_denied');
    expect(() => scopedRegistrarSubmission(instanceId, pin, oldIssuerPath, options))
      .toThrow('qa_registrar_maintenance');
    for (const fields of [{ brain_token_file: '/wrong' }, { actor: 'wrong' }, { probe_profile: '/wrong' }]) {
      set(copyPath, { ...copy, ...fields });
      expect(() => client.register(envelope)).toThrow('qa_registrar_maintenance');
      expect(verifier.verify).toThrow('qa_registrar_maintenance');
    }
    set(copyPath, copy);
    files.set(probeProfile, Buffer.from('changed'));
    expect(verifier.verify).toThrow('qa_registrar_maintenance');
    files.set(probeProfile, probe);
    expect(() => verifier.verify()).not.toThrow();
    set(configPrefix + '.json', { ...descriptor, socket: '/global.sock' });
    expect(() => client.register(envelope)).toThrow('qa_registrar_maintenance');
    expect(() => scopedRegistrarSubmission(instanceId, pin, copyPath, options))
      .toThrow('qa_registrar_instance_invalid');
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(socketDirectory, { recursive: true, force: true });
  }
});

it('在现有 Unix 登记 socket 上将评审封包交给阶段登记，并保留补件路由', async () => {
  await withRegistrar(
    input => ({ case: input }),
    input => ({ stage: input }),
    async socketPath => {
      const input = { body: 'fixture-body', signature: 'fixture-signature' };
      await expect(post(socketPath, '/v1/register', input))
        .resolves.toEqual({ status: 200, body: { case: input } });
      await expect(post(socketPath, '/v1/stage', input))
        .resolves.toEqual({ status: 200, body: { stage: input } });
    },
  );
});

it.each([false, true])('阶段登记签名和重放验证适用限定路由（%s）', async scoped => {
  const taskId = randomUUID();
  const result = codingStageReceipt(taskId);
  const { ship_candidate: candidate, coding_pathway_selection: selection,
    coding_pathway_stage_verification: stage } = result;
  const now = Date.now();
  candidate.recorded_at = new Date(now - 5000).toISOString();
  const task = { id: taskId, status: 'in_progress', task_type: 'dev', executor_kind: 'headed-session',
    claimed_by: candidate.actor, payload: { repo: 'cecelia', headed_manual: 'true', work_kind: 'coding_mutation',
      branch: 'cp-original', routing_receipt_id: randomUUID(), base_sha: 'f'.repeat(40) }, result };
  const identity = { task_id: taskId, repo: candidate.repo, pr: candidate.pr_number, base: 'b'.repeat(40),
    head: candidate.head_sha, criteria_sha256: authority.criteriaDigest(selection.acceptance) };
  const pull = { ...identity, state: 'OPEN', merged: false, base_ref: 'refs/heads/main', head_ref: task.payload.branch };
  const ledger = { readTask: async id => id === taskId ? task : null, readPullRequest: async () => pull };
  const keys = generateKeyPairSync('ed25519');
  const outsider = generateKeyPairSync('ed25519');
  const reviewer = 'poteto:independent-reviewer';
  const initial = { schema_version: stageReviewSchema, ...identity, development_actor: candidate.actor,
    development_run_id: null, pending_criteria: stage.pending_criteria, review_thread_id: randomUUID(),
    reviewer, issued_at: new Date(now).toISOString() };
  const signed = (fields = {}, privateKey = keys.privateKey) => {
    const bytes = Buffer.from(JSON.stringify({ ...initial, ...fields }));
    return { body: bytes.toString('base64url'), signature: sign(null, bytes, privateKey).toString('base64url') };
  };
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-stage-registry-')));
  try {
    const store = createPotetoQaStageStore({ root: path.join(directory, 'stage'), publicKey: keys.publicKey,
      ownerUid: process.getuid(), readerGid: process.getgid(), protectParents: false, now: () => now });
    const context = liveQaStageContext(task, identity, pull);
    let hasPreMergeCase = true;
    const route = routeFixture(identity, now, { scoped });
    let revokeDuringRead = false;
    const operation = createStageRegistration({ ledger, publicKey: keys.publicKey, store, reviewer,
      ensureActive: binding => route.guard('/v1/stage', binding), readCase: () => {
        if (revokeDuringRead) route.files.delete(route.scopePath);
        return hasPreMergeCase;
      } });
    await withRegistrar(undefined, operation, async socketPath => {
      const acknowledged = signed();
      await expect(post(socketPath, '/v1/stage', acknowledged)).resolves.toMatchObject({ status: 409 });
      await expect(submitStageApproval(acknowledged, socketPath))
        .rejects.toThrow('qa_stage_submit_rejected');
      hasPreMergeCase = false;
      for (const invalid of [
        signed({}, outsider.privateKey), signed({ reviewer: candidate.actor }),
        signed({ issued_at: new Date(now - 6000).toISOString() }),
        signed({ head: 'c'.repeat(40) }), signed({ task_id: randomUUID() }),
        signed({ pending_criteria: selection.acceptance }),
      ]) {
        await expect(post(socketPath, '/v1/stage', invalid)).resolves.toMatchObject({ status: 409 });
      }
      expect(store.read(context)).toBeNull();
      if (scoped) {
        revokeDuringRead = true;
        await expect(post(socketPath, '/v1/stage', acknowledged)).resolves.toMatchObject({ status: 503 });
        expect(store.read(context)).toBeNull();
        revokeDuringRead = false;
        route.set(route.scopePath, route.scope);
      }
      const receipt = await submitStageApproval(acknowledged, socketPath);
      expect(store.read(context)).toMatchObject({ ...receipt, pending_criteria: stage.pending_criteria });
      await expect(submitStageApproval(acknowledged, socketPath)).resolves.toEqual(receipt);
      await expect(post(socketPath, '/v1/stage', signed({ review_thread_id: randomUUID() })))
        .resolves.toMatchObject({ status: 409 });
      route.files.delete(route.scopePath);
      await expect(post(socketPath, '/v1/stage', acknowledged)).resolves.toMatchObject({ status: scoped ? 503 : 200 });
    });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

it('送件客户端拒绝与所发封包不同的回执摘要', async () => {
  await withRegistrar(undefined, () => ({ receipt_sha256: '0'.repeat(64) }), async socketPath => {
    await expect(submitStageApproval({
      body: Buffer.from('{}').toString('base64url'), signature: 'a'.repeat(86),
    }, socketPath)).rejects.toThrow('qa_stage_submit_registration_unconfirmed');
  });
});

it('真实 Unix 登记服务忙时向阶段作者返回可有界重试的错误', async () => {
  let entered, release;
  const active = new Promise(resolve => { entered = resolve; });
  const finish = new Promise(resolve => { release = resolve; });
  await withRegistrar(async () => { entered(); await finish; return {}; }, () => {
    throw Error('busy request must not run');
  }, async socketPath => {
    const other = post(socketPath, '/v1/register', {});
    try {
      await active;
      await expect(submitStageApproval({
        body: Buffer.from('{}').toString('base64url'), signature: 'a'.repeat(86),
      }, socketPath)).rejects.toThrow('qa_stage_submit_unavailable');
    } finally { release(); await other; }
  });
});

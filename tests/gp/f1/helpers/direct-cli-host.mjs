import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { runManagedPotetoQa } from '../../../../packages/brain/scripts/fleet-worker/poteto-qa-ledger.mjs';
import { createPotetoQaProbe } from '../../../../packages/brain/scripts/fleet-worker/poteto-qa-probe.mjs';

// 宿主 CI 从受管账本入口验证。保护镜像另由真实启动器加载同一业务用例。
export function createHost({ repoDir, scratchRoot, legacyCase }) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const token = randomUUID();
  const manifest = { repo: 'perfectuser21/cecelia', image: 'sha256:' + createHash('sha256').update('node').digest('hex'),
    schema_version: 'poteto-qa-cases/v3', repository: repoDir, registrations: [], cases: [legacyCase] };
  const probe = createPotetoQaProbe({ manifest, loadRegistration: () => null });
  function createRunner({ task, evaluate, brainUrl }) {
    let request, completion;
    return {
      async start(input) {
        assert.equal(request, undefined);
        request = input;
        const { request_nonce, machine_id, ...pin } = input;
        completion = runManagedPotetoQa({ pin, stdin: task.description }, {
          ledger: { brainUrl: brainUrl(), brainToken: token, githubToken: process.env.GITHUB_TOKEN },
          signingKey: privateKey, readManifest: () => manifest,
          runSession: session => evaluate({ ...session, repoDir }),
          codex: { actor: 'qa', scratchRoot, model: 'offline', codexBin: process.execPath,
            codexAuth: { mode: 'subscription', home: scratchRoot }, readIsolatedEvidence: probe },
        }).then(envelope => ({ envelope }), error => ({ error }));
        return { status: 'accepted' };
      },
      async readRequest() {
        assert.ok(completion);
        const { envelope, error } = await completion;
        if (error) throw error;
        assert.deepEqual(task.result.independent_e2e, envelope);
        return request;
      },
    };
  }
  return { manifest, publicKey, token, createRunner };
}

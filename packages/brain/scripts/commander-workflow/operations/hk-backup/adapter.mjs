import { constants } from 'node:fs';
import { open, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ACTIVITY_KEY, COMPARE_MS, MIN_NONZERO_MIB, UUID, VALIDATION_INPUT, VOLUME_BYTES, WORKFLOW_KEY } from './spec.mjs';
import { compareVolume, readSignedReceipt, requireBackup, sha256, validateReceipt, verifySourceBytes } from './verify.mjs';

const id = new RegExp(UUID);
const readonly = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const evidencePath = 'hk-backup-verification.json';

export function assertReadOnlyMount(mountInfo, target) {
  const mounts = mountInfo.trim().split('\n').map(line => {
    const fields = line.split(' ');
    const point = fields[4]?.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
    return { point, mountId: Number(fields[0]), readOnly: fields[5]?.split(',').includes('ro') === true };
  });
  const matches = mounts.filter(({ point }) => point === target || point?.startsWith(target + '/'));
  const [match] = matches;
  requireBackup(matches.length === 1 && match.point === target && match.readOnly
    && Number.isSafeInteger(match.mountId) && match.mountId > 0, 'mount_not_isolated');
  return match.mountId;
}

async function readSmall(file, max) {
  const handle = await open(file, readonly);
  try {
    const stat = await handle.stat();
    requireBackup(stat.isFile() && stat.size > 0 && stat.size <= max, 'evidence_file_invalid');
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes);
    requireBackup(bytesRead === stat.size, 'evidence_file_invalid');
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function admit(run) {
  // Worker configuration owns the root and issuer key. The workflow input carries only identities.
  const root = process.env.FOUNDATION_HK_BACKUP_EVIDENCE_ROOT;
  const keyFile = process.env.FOUNDATION_HK_BACKUP_EVIDENCE_PUBLIC_KEY_FILE;
  requireBackup(path.isAbsolute(root ?? '') && path.isAbsolute(keyFile ?? ''), 'authority_missing');
  const mount = path.join(await realpath(root), run.run_id);
  requireBackup(await realpath(mount) === mount, 'mount_not_isolated');
  const mountId = assertReadOnlyMount(await readFile('/proc/self/mountinfo', 'utf8'), mount);
  const bytes = await readSmall(path.join(mount, 'receipt.json'), 64 * 1024);
  const signature = await readSmall(path.join(mount, 'receipt.sig'), 64);
  const receipt = readSignedReceipt(bytes, signature, await readSmall(keyFile, 4096));
  validateReceipt(receipt, run, { mountId });
  verifySourceBytes(await readSmall(path.join(mount, 'backupVolume.py'), 1024 * 1024));
  const images = ['source.img', 'backup.img'];
  requireBackup(images.every(name => /^\d+:\d+:\d+:\d+:\d+$/.test(receipt.image_fingerprints?.[name] ?? '')),
    'image_binding_invalid');
  return { mount, receipt, receiptDigest: sha256(bytes), images };
}

function matchesRunInput(input, runId) {
  return input?.run_tag === runId
    && Object.entries(VALIDATION_INPUT).every(([key, value]) => input[key] === value)
    && ['source', 'fixture_id', 'mount_id'].every(key => !Object.hasOwn(input, key));
}

export function createRuntime({ profile, run, verifySource }) {
  requireBackup(run.contract.workflow === WORKFLOW_KEY && id.test(run.task_id) && id.test(run.run_id)
    && matchesRunInput(run.input, run.run_id) && Object.keys(run.input).length === Object.keys(VALIDATION_INPUT).length + 1,
  'identity_invalid');
  const recordPath = path.join(profile.cwd, evidencePath);
  async function authorize(activity, input) {
    requireBackup(activity.key === ACTIVITY_KEY && matchesRunInput(input, run.run_id), 'identity_invalid');
    await verifySource();
    return admit(run);
  }
  async function readResult(admission) {
    const saved = JSON.parse(await readSmall(recordPath, 4096));
    requireBackup(saved.run_id === run.run_id && saved.task_id === run.task_id
      && saved.outputs.receipt_sha256 === admission.receiptDigest && saved.outputs.volume_bytes === VOLUME_BYTES
      && saved.outputs.nonzero_mib === admission.receipt.nonzero_mib
      && Number.isSafeInteger(saved.outputs.compare_elapsed_ms) && saved.outputs.compare_elapsed_ms >= 0
      && saved.outputs.compare_elapsed_ms <= COMPARE_MS, 'readback_invalid');
    return {
      schema_version: 1, run_tag: run.run_id, status: 'completed', outputs: saved.outputs,
      metrics: {}, evidence: [evidencePath], execution_stopped: true,
    };
  }
  return {
    decide(request) {
      const { protocol, run_id, definition_sha256, sequence, state_sha256, allowed_actions } = request;
      return { protocol, run_id, definition_sha256, sequence, state_sha256, ...allowed_actions[0],
        reason: '使用冻结合同与已核验证据推进' };
    },
    async executeActivity(activity, input, { signal, deadlineMs }) {
      const admitted = await authorize(activity, input);
      const [sourceName, backupName] = admitted.images;
      const source = await open(path.join(admitted.mount, sourceName), readonly);
      let backup;
      try {
        backup = await open(path.join(admitted.mount, backupName), readonly);
        const timeoutMs = Math.min(COMPARE_MS, deadlineMs - Date.now(), admitted.receipt.lease.expires_at_ms - Date.now());
        requireBackup(timeoutMs > 0, 'comparison_deadline');
        const result = await compareVolume(source, backup, {
          expectedFingerprints: admitted.images.map(name => admitted.receipt.image_fingerprints[name]), timeoutMs, signal,
        });
        requireBackup(result.nonzero_mib >= MIN_NONZERO_MIB && result.nonzero_mib === admitted.receipt.nonzero_mib,
          'fixture_sparse_count_invalid');
        const current = await authorize(activity, input);
        requireBackup(current.receiptDigest === admitted.receiptDigest && !signal?.aborted && Date.now() < deadlineMs,
          'evidence_changed');
        const outputs = { ...result, receipt_sha256: admitted.receiptDigest };
        await writeFile(recordPath, JSON.stringify({ task_id: run.task_id, run_id: run.run_id, outputs }),
          { flag: 'wx', mode: 0o600, flush: true });
        return readResult(admitted);
      } finally {
        await Promise.all([source.close(), backup?.close()]);
      }
    },
    async checkActivity(activity, result, { phase, input }) {
      try {
        const admitted = await authorize(activity, input);
        if (phase === 'end') {
          const observed = await readResult(admitted);
          requireBackup(result?.status === 'completed' && Object.keys(observed.outputs)
            .every(key => result.outputs?.[key] === observed.outputs[key]), 'readback_invalid');
        }
        return { verdict: 'pass', reason: 'backup_evidence_verified' };
      } catch (error) {
        return { verdict: 'fail', reason: error.message.startsWith('hk_backup_') ? error.message : 'hk_backup_evidence_unreadable' };
      }
    },
    async inspectActivity(activity, input, { identity }) {
      try {
        const result = await readResult(await authorize(activity, input));
        return { state: 'completed', identity, execution_stopped: true, result };
      } catch {
        return { state: 'unknown', identity, execution_stopped: false };
      }
    },
  };
}

import { createHash, createPublicKey, verify } from 'node:crypto';
import { COMPARE_MS, MIB, MIN_NONZERO_MIB, PERMISSION, SOURCE, THAW_MS, UUID, VOLUME_BYTES } from './spec.mjs';

export function requireBackup(ok, reason) {
  if (!ok) throw Object.assign(new Error('hk_backup_' + reason), { executionStopped: true });
}

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const duration = (ms, limit) => Number.isSafeInteger(ms) && ms >= 0 && ms <= limit;
const positive = value => Number.isSafeInteger(value) && value > 0;
const id = new RegExp(UUID);

export function requirePinnedSource(source) {
  requireBackup(source && Object.keys(source).length === Object.keys(SOURCE).length
    && Object.entries(SOURCE).every(([key, value]) => source[key] === value), 'source_drift');
}

export function verifySourceBytes(bytes) {
  const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  requireBackup(blob === SOURCE.blob && sha256(bytes) === SOURCE.sha256, 'source_drift');
}

export function readSignedReceipt(bytes, signature, publicKeyPem) {
  const publicKey = createPublicKey(publicKeyPem);
  requireBackup(publicKey.asymmetricKeyType === 'ed25519' && signature.length === 64
    && verify(null, bytes, publicKey, signature), 'receipt_signature_invalid');
  return JSON.parse(bytes);
}

export function validateReceipt(receipt, { task_id, run_id }, { mountId, now = Date.now() }) {
  requirePinnedSource(receipt?.source);
  const { lease, observations } = receipt;
  requireBackup(receipt.protocol === 'canvas-hk-backup-evidence-v1'
    && lease?.environment === 'hk-vps-staging' && lease.permission === PERMISSION
    && lease.task_id === task_id && lease.run_id === run_id
    && typeof lease.fixture_id === 'string' && id.test(lease.fixture_id)
    && positive(mountId) && lease.mount_id === mountId
    && lease.one_time === true && Number.isSafeInteger(lease.expires_at_ms)
    && Number.isSafeInteger(lease.issued_at_ms) && lease.issued_at_ms <= now && now < lease.expires_at_ms, 'lease_invalid');

  const { baseline, candidate, restoration, failure, source_change: change, thaw_guard: guard } = observations ?? {};
  requireBackup(receipt.volume_bytes === VOLUME_BYTES && receipt.nonzero_mib >= MIN_NONZERO_MIB
    && Number.isSafeInteger(receipt.nonzero_mib) && receipt.nonzero_mib <= VOLUME_BYTES / MIB
    && baseline?.status === 'compare_timeout' && baseline.compare_limit_ms === COMPARE_MS
    && baseline.thawed === true && baseline.writable === true, 'fixture_invalid');
  const timing = candidate?.timings_ms;
  requireBackup(candidate?.comparison === 'full_byte_compare' && candidate.compared_bytes === VOLUME_BYTES
    && candidate.compare_limit_ms === COMPARE_MS && candidate.thawed === true && candidate.writable === true
    && duration(timing?.compare, COMPARE_MS) && duration(timing.frozen, THAW_MS) && timing.compare <= timing.frozen
    && ['scan', 'sparse_copy', 'flush'].every(key => duration(timing[key], Number.MAX_SAFE_INTEGER)),
  'comparison_receipt_invalid');

  const quotas = restoration?.project_quotas;
  requireBackup(positive(restoration?.files_checked) && restoration.file_mismatches === 0
    && positive(restoration.sqlite_checked) && restoration.sqlite_failures === 0
    && Array.isArray(quotas) && quotas.length === 6 && new Set(quotas.map(item => item?.project_id)).size === 6
    && quotas.every(item => positive(item?.project_id) && positive(item.expected_quota_bytes)
      && item.actual_quota_bytes === item.expected_quota_bytes && item.inherit === true)
    && positive(restoration.ordinary_uid) && restoration.quota_write_errno === 'EDQUOT', 'restoration_invalid');
  requireBackup(guard?.independent === true && guard.timeout_ms === THAW_MS
    && guard.termination_signal === 'SIGKILL' && guard.automatically_thawed === true && guard.writable === true
    && positive(guard.writable_after_ms) && guard.writable_after_ms <= THAW_MS
    && failure?.injected === true && failure.automatically_thawed === true && failure.writable === true
    && duration(failure.thawed_after_ms, THAW_MS), 'thaw_invalid');
  requireBackup(change?.injected_after_freeze === true && change.rejected === true
    && change.backup_published === false && change.automatically_thawed === true && change.writable === true
    && duration(change.thawed_after_ms, THAW_MS), 'change_rejection_invalid');
}

export const fingerprint = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

export async function compareVolume(source, backup, {
  volumeBytes = VOLUME_BYTES, chunkBytes = MIB, minNonzero = MIN_NONZERO_MIB,
  timeoutMs = COMPARE_MS, now = () => performance.now(), signal, expectedFingerprints,
} = {}) {
  const started = now();
  const checkTime = () => {
    requireBackup(!signal?.aborted && now() - started <= timeoutMs, 'comparison_deadline');
  };
  const before = await Promise.all([source.stat({ bigint: true }), backup.stat({ bigint: true })]);
  requireBackup(before.every(stat => stat.isFile() && stat.size === BigInt(volumeBytes))
    && (before[0].dev !== before[1].dev || before[0].ino !== before[1].ino), 'volume_identity_invalid');
  if (expectedFingerprints !== undefined) {
    requireBackup(before.every((stat, index) => fingerprint(stat) === expectedFingerprints[index]), 'image_binding_invalid');
  }
  const left = Buffer.alloc(chunkBytes);
  const right = Buffer.alloc(chunkBytes);
  const zero = Buffer.alloc(chunkBytes);
  let nonzero = 0;
  async function readExact(file, buffer, length, position) {
    for (let offset = 0; offset < length;) {
      checkTime();
      const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
      requireBackup(bytesRead > 0, 'volume_short_read');
      offset += bytesRead;
    }
  }
  for (let position = 0; position < volumeBytes; position += chunkBytes) {
    const length = Math.min(chunkBytes, volumeBytes - position);
    const reads = await Promise.allSettled([
      readExact(source, left, length, position), readExact(backup, right, length, position),
    ]);
    for (const read of reads) if (read.status === 'rejected') throw read.reason;
    const chunk = left.subarray(0, length);
    requireBackup(chunk.equals(right.subarray(0, length)), 'volume_bytes_mismatch');
    if (!chunk.equals(zero.subarray(0, length))) nonzero++;
  }
  const after = await Promise.all([source.stat({ bigint: true }), backup.stat({ bigint: true })]);
  requireBackup(after.every((stat, index) => fingerprint(stat) === fingerprint(before[index])), 'volume_changed');
  requireBackup(nonzero >= minNonzero, 'fixture_sparse_count_invalid');
  const elapsed = Math.ceil(now() - started);
  requireBackup(!signal?.aborted && elapsed <= timeoutMs, 'comparison_deadline');
  return { volume_bytes: volumeBytes, nonzero_mib: nonzero, compare_elapsed_ms: elapsed };
}

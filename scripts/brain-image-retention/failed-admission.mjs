import { isDeepStrictEqual as equal } from 'node:util';
import { readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { IMAGE, UUID, VERSION, fail } from './policy.mjs';

const sha = /^[a-f0-9]{40}$/;
const day = 86400000;
const canonicalTime = value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

async function history(store, ledger, now) {
  const rows = new Map();
  for (const name of await readdir(store.root)) {
    if (!name.startsWith('deployment-') || !name.endsWith('.json')) continue;
    const id = name.slice(11, -5);
    if (!UUID.test(id)) throw fail('INVALID_DEPLOYMENT');
    if (id === ledger.pending.deployment_id) continue;
    const row = await store.read(name);
    const { request, previous, receipt, target_image_id } = row;
    if (Object.keys(row).some(key => !['request', 'previous', 'receipt', 'target_image_id', 'release_owner'].includes(key))
        || Object.keys(request).sort().join() !== 'deployment_id,git_sha,version'
        || request.deployment_id !== id || !sha.test(request.git_sha) || !VERSION.test(request.version)
        || !IMAGE.test(previous.id) || !sha.test(previous.git_sha) || !Array.isArray(previous.tags)
        || (Object.hasOwn(row, 'target_image_id') && !IMAGE.test(target_image_id))
        || receipt.deployment_id !== id || !IMAGE.test(receipt.image_id) || !VERSION.test(receipt.version)
        || receipt.actor !== 'brain-deploy:us-vps' || !canonicalTime(receipt.confirmed_at) || Date.parse(receipt.confirmed_at) > now
        || !(receipt.outcome === 'success' && receipt.git_sha === request.git_sha && receipt.version === request.version
          || receipt.outcome === 'recovered' && receipt.image_id === previous.id && receipt.git_sha === previous.git_sha))
      throw fail('DEPLOY_HISTORY_UNKNOWN');
    rows.set(id, row);
  }
  const latest = [...rows.values()].map(x => x.receipt).filter(x => x.outcome === 'success')
    .sort((a, b) => Date.parse(b.confirmed_at) - Date.parse(a.confirmed_at));
  const byImage = new Map();
  for (const entry of latest) if (!byImage.has(entry.image_id)) byImage.set(entry.image_id, entry);
  const recorded = [...byImage.values()].slice(0, 128);
  if (!equal(ledger.successes, recorded)) throw fail('DEPLOY_HISTORY_UNKNOWN');
  return [...rows.values()];
}

function admissionLog({ text, start, end }, image, { request, previous, receipt }) {
  const created = Date.parse(image.created_at);
  const recovered = Date.parse(receipt.confirmed_at);
  if (!(start < created && created < end && end <= recovered && recovered - end < 300000)) return false;
  const { git_sha, version } = request;
  const lines = text.split('\n');
  const started = lines[0].slice('[deploy-webhook] starting at '.length);
  const candidate = lines.at(-3)?.slice('Untagged: '.length);
  const prefix = 'cecelia-brain:candidate-' + git_sha + '-';
  const step = lines.find(line => line.includes(' exporting manifest list ' + image.id + ' ') && line.endsWith(' done'))?.split(' ')[0];
  const cleanup = lines.at(-4)?.match(/^\[staging-timing\] request=([a-f0-9-]+) sha=([a-f0-9]{40}) phase=cleanup duration_ms=\d+$/);
  if (lines[0] !== '[deploy-webhook] starting at ' + started || !canonicalTime(started) || Math.abs(Date.parse(started) - start) > 2000
      || !candidate?.startsWith(prefix) || !UUID.test(candidate.slice(prefix.length))
      || !UUID.test(cleanup?.[1]) || cleanup[2] !== git_sha || !/^#\d+$/.test(step)
      || lines.some(line => /切换|回滚|bluegreen|rollback|switch|phase=(?:migrate|promote)/i.test(line))
      || ['Loaded image', '[staging-timing]', '=== Build complete', '[deploy-webhook] starting', '  GIT_SHA=', '🔎 SHA 对账：',
        'Docker盘不足以安全恢复候选快照或容量非法'].some(prefix => lines.filter(line => line.startsWith(prefix)).length !== 1)
      || lines.filter(line => line.startsWith('BUILD_TIMING ')).length !== 4) return false;
  const markers = [
    '[deploy-webhook] starting at ' + started,
    '[deploy-webhook] cmd: bash /root/cecelia/scripts/deploy-local.sh main',
    '[deploy-webhook] cwd: /root/cecelia', 'DEPLOY_ORDER_ACCEPTED',
    `🔎 SHA 对账：origin/main=${git_sha} 生产=${previous.git_sha} → 不等，强制走 Brain 部署`,
    'DEPLOY_ORDER_ACCEPTED', `=== Building cecelia-brain:${version} (from origin/main) ===`, '  GIT_SHA=' + git_sha,
    `BUILD_TIMING {"phase":"image_build","event":"begin","sha":"${git_sha}"}`,
  ];
  let position = -1;
  for (const line of markers) {
    const index = lines.indexOf(line, position + 1);
    if (index <= position || (line !== 'DEPLOY_ORDER_ACCEPTED' && index !== lines.lastIndexOf(line))) return false;
    position = index;
  }
  const completed = phase => new RegExp('^BUILD_TIMING {"phase":"' + phase + '","event":"completed","sha":"' + git_sha + '","duration_seconds":[0-9]+}$');
  const tail = [
    new RegExp('^' + step + ' exporting manifest list ' + image.id + ' [0-9.]+s done$'),
    step + ' naming to docker.io/library/' + candidate + ' done',
    new RegExp('^' + step + ' DONE [0-9.]+s$'), completed('image_build'),
    /^\[release\] us_available_bytes=\d+ required_bytes=\d+( shortfall_bytes=0)?$/,
    `BUILD_TIMING {"phase":"image_transfer","event":"begin","sha":"${git_sha}"}`,
    'Loaded image ID: ' + image.id, completed('image_transfer'), '', '=== Build complete ===',
    '  cecelia-brain:' + version, '  cecelia-brain:latest', /^  Size: [0-9.]+[MG]B$/, '',
    'Docker盘不足以安全恢复候选快照或容量非法', cleanup[0], 'Untagged: ' + candidate, 'Deleted: ' + image.id, '',
  ];
  return position < lines.length - tail.length && tail.every((rule, i) => {
    const line = lines.at(i - tail.length);
    return typeof rule === 'string' ? rule === line : rule.test(line);
  });
}

function referenced(snapshot, image, version) {
  const full = image.id.slice(7);
  const alias = ref => {
    const suffix = ref.split('@').at(-1).replace(/^sha256:/, '');
    return (/^[a-f0-9]{4,64}$/.test(suffix) && full.startsWith(suffix))
      || ref.split('@')[0].replace(/^(?:(?:index\.)?docker\.io\/)?(?:library\/)?/, '') === 'cecelia-brain:' + version
      || ref.includes('candidate-' + image.git_sha + '-') || ref.includes('prev-' + version + '-' + image.git_sha.slice(0, 12));
  };
  return snapshot.containers.some(x => alias(x.source))
    || snapshot.images.some(x => x.parent === image.id || x.digests.some(d => d.endsWith('@' + image.id)));
}

function passed(readback) {
  return readback?.protocol === 'brain-release-readback/v1' && readback.status === 'passed'
    && readback.scope === 'read_only' && readback.external_services === 'not_evaluated'
    && /^[0-9a-f]{64}$/.test(readback.container_id) && /^[0-9a-f]{64}$/.test(readback.task_sample_sha256)
    && [0, 1].includes(readback.task_count);
}

export async function failedAdmission({ snapshot, ledger, keep, protectedVersions, store, evidence, now, inFlight }) {
  const candidates = snapshot.images.filter(x => x.id !== inFlight && !keep.has(x.id) && !x.tags.length && !x.digests.length
    && sha.test(x.git_sha) && x.git_sha !== ledger.pending.request.git_sha && Date.parse(x.created_at) < now - day
    && ledger.successes.some(s => s.git_sha === x.git_sha && !protectedVersions.has(s.version)))
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  if (!candidates.length) return;
  const rows = await history(store, ledger, now);
  for (const image of candidates) {
    const { id, git_sha } = image;
    if (rows.some(x => [x.previous.id, x.receipt.image_id, x.target_image_id].includes(id))) continue;
    const matches = rows.filter(x => x.request.git_sha === git_sha);
    const failures = matches.filter(x => x.receipt.outcome === 'recovered');
    const successes = matches.filter(x => x.receipt.outcome === 'success');
    if (failures.length !== 1 || successes.length !== 1 || matches.some(x => x.target_image_id)) continue;
    const [failure] = failures, [success] = successes;
    const { version } = failure.request;
    const date = Date.parse(failure.receipt.confirmed_at);
    if (rows.some(x => x !== failure && Date.parse(x.receipt.confirmed_at) >= Date.parse(image.created_at)
        && Date.parse(x.receipt.confirmed_at) <= date)) continue;
    if (protectedVersions.has(version) || referenced(snapshot, image, version) || date >= now - day
        || failure.previous.git_sha === git_sha || !success.previous.tags.includes('cecelia-brain:' + failure.receipt.version)
        || !failure.previous.tags.includes('cecelia-brain:' + failure.receipt.version)
        || success.request.version !== version || success.previous.id !== failure.previous.id
        || success.previous.git_sha !== failure.previous.git_sha || Date.parse(success.receipt.confirmed_at) <= date
        || !passed(success.receipt.business_readback) || !ledger.successes.some(x => equal(x, success.receipt))) continue;
    const logs = evidence.logs(Date.parse(image.created_at), date);
    const matching = logs.filter(x => x.text.includes(id) || x.text.includes('  GIT_SHA=' + git_sha));
    if (matching.length !== 1 || !admissionLog(matching[0], image, failure) || !evidence.source(git_sha, version)) continue;
    return { id, git_sha, version, daemon_id: snapshot.daemon_id, recovered: failure.receipt, success: success.receipt,
      log_sha256: createHash('sha256').update(matching[0].text).digest('hex') };
  }
}

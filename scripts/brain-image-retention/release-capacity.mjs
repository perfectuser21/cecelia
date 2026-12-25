import { isDeepStrictEqual as equal } from 'node:util';
import { failedAdmission } from './failed-admission.mjs';
import { fail, IMAGE, UUID, VERSION, protectedImages } from './policy.mjs';

const prefix = 'cecelia-brain:';
const byVersion = (a, b) => b.localeCompare(a, 'en', { numeric: true });

export function validRequest(request) {
  return UUID.test(request?.deployment_id) && VERSION.test(request.version) && /^[a-f0-9]{40}$/.test(request.git_sha);
}

function validReceipt(proof, image) {
  return IMAGE.test(image.id) && image.tag.startsWith(prefix) && VERSION.test(image.tag.slice(prefix.length))
    && typeof proof?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(proof.sha256)
    && Number.isSafeInteger(proof.bytes) && proof.bytes > 0
    && equal(proof, { ...image, sha256: proof.sha256, bytes: proof.bytes });
}

function validateDeployment(snapshot, ledger, row, request, owner, now) {
  const pending = ledger?.pending, previous = pending?.previous;
  if (!owner || !validRequest(request)
      || ledger?.cleanup_run_id != null || pending?.deployment_id !== request.deployment_id
      || !equal(pending.request, request) || !equal(pending.release_owner, owner)
      || !Number.isFinite(Date.parse(pending.begun_at)) || Date.parse(pending.begun_at) > now
      || Object.hasOwn(pending, 'target_image_id') || Object.hasOwn(pending, 'recovering')
      || !equal(row, { request, release_owner: owner, previous, receipt: null })) throw fail('RELEASE_DEPLOYMENT_MISMATCH');
  const current = snapshot.containers.find(x => x.name === '/cecelia-node-brain' && x.running);
  const image = snapshot.images.find(x => x.id === current?.image_id);
  if (!image || image.id !== previous?.id || !/^[a-f0-9]{40}$/.test(previous.git_sha) || image.git_sha !== previous.git_sha
      || !Array.isArray(previous.tags) || !(previous.tags.some(tag => image.tags.includes(tag))
        || (previous.tags.includes(prefix + request.version)
            && image.tags.includes(`cecelia-brain:prev-${request.version}-${previous.git_sha.slice(0, 12)}`)))
      || snapshot.containers.some(x => typeof x.source !== 'string' || !x.source || (x.running && x.name === '/cecelia-bluegreen-sidecar'))) throw fail('RELEASE_IDENTITY_CHANGED');
}

function releaseState(snapshot, ledger, row, request, owner, now = Date.now()) {
  validateDeployment(snapshot, ledger, row, request, owner, now);
  const keep = protectedImages(snapshot, { ...ledger, pending: null }, now);
  const successes = ledger.successes.toSorted((a, b) => Date.parse(b.confirmed_at) - Date.parse(a.confirmed_at));
  if (successes.some(x => x.outcome !== 'success') || new Set(successes.map(x => x.image_id)).size !== successes.length)
    throw fail('DEPLOY_HISTORY_UNKNOWN');
  const versions = new Set(snapshot.images.flatMap(image => image.tags.filter(tag => tag.startsWith(prefix))
    .map(tag => tag.slice(prefix.length)).filter(tag => VERSION.test(tag))));
  const protectedVersions = new Set([request.version, ...[...versions].sort(byVersion).slice(0, 5),
    ...[...new Set(successes.map(x => x.version))].slice(0, 5)]);
  const references = new Set(snapshot.containers.map(({ source }) =>
    source.split('@', 1)[0].replace(/^(?:(?:index\.)?docker\.io\/)?(?:library\/)?/, '')));
  const candidates = [];
  for (const success of successes.slice(5).reverse()) {
    const { image_id: id, version, git_sha } = success;
    const tag = prefix + version;
    if (keep.has(id) || protectedVersions.has(version) || references.has(tag) || git_sha === request.git_sha
        || Date.parse(success.confirmed_at) >= Date.parse(successes[4].confirmed_at)) continue;
    const image = snapshot.images.find(x => x.id === id);
    if (image && image.git_sha === git_sha && equal(image.tags, [tag])
        && (image.digests.length === 0 || equal(image.digests, [`cecelia-brain@${id}`])))
      candidates.push({ id, tag, daemon_id: snapshot.daemon_id });
  }
  return { images: candidates, snapshot, ledger, keep, protectedVersions, now };
}

export function retiredImages(...args) {
  return releaseState(...args).images;
}

const auditName = id => {
  if (!IMAGE.test(id)) throw fail('INVALID_IMAGE');
  return `archive-${id.slice(7)}.json`;
};

export async function restoreCapacity({ store, docker, request, owner, measure, archive, evidence, inFlight }) {
  return store.withLock(async held => {
    const initialOwner = owner();
    const lease = { ...held, assertHeld: async () => {
      await held.assertHeld();
      if (!initialOwner || !equal(initialOwner, owner())) throw fail('RELEASE_OWNER_CHANGED');
    } };
    const inspect = async () => {
      await lease.assertHeld();
      const snapshot = await docker.snapshot(lease);
      const ledger = await store.read('ledger.json');
      const row = await store.read(`deployment-${request.deployment_id}.json`);
      return releaseState(snapshot, ledger, row, request, owner());
    };
    let state = await inspect();
    const settle = async attempt => {
      const { id, tag } = attempt.failed ?? attempt.archive;
      const valid = attempt.failed ? !attempt.archive && IMAGE.test(id) && attempt.failed.daemon_id === state.snapshot.daemon_id
        && attempt.failed.recovered?.outcome === 'recovered' && attempt.failed.success?.outcome === 'success'
        && attempt.failed.success.image_id !== id && /^[a-f0-9]{64}$/.test(attempt.failed.log_sha256)
        : validReceipt(attempt.archive, { tag, id, daemon_id: state.snapshot.daemon_id });
      if (!valid
          || !validRequest(attempt.request) || !Number.isFinite(Date.parse(attempt.attempted_at))
          || !Number.isSafeInteger(attempt.before.shortfall_bytes) || attempt.before.shortfall_bytes <= 0
          || state.snapshot.images.some(x => x.id === id || x.tags.includes(tag))
          || await docker.absent(id, lease) !== true) throw fail('RELEASE_DELETE_UNCONFIRMED');
      const after = measure();
      await store.save(auditName(id), { ...attempt, after, status: 'removed', confirmed_at: new Date().toISOString() }, lease);
      await store.save('release-archive.json', { status: 'settled' }, lease);
      return after;
    };
    const pending = await store.read('release-archive.json');
    if (pending?.status === 'attempted') await settle(pending);
    else if (pending && pending.status !== 'settled') throw fail('RELEASE_DELETE_UNCONFIRMED');
    const failedCandidate = async () => {
      if (!evidence) return;
      try { return await failedAdmission({ ...state, store, evidence, inFlight }); }
      catch { process.stderr.write('FAILED_ADMISSION_UNCONFIRMED\n'); }
    };
    let before = measure();
    while (before.shortfall_bytes > 0) {
      const failed = await failedCandidate();
      const image = failed ?? state.images[0];
      if (!image) throw fail('RELEASE_CAPACITY_INSUFFICIENT');
      if (await store.read(auditName(image.id))) throw fail('RELEASE_DELETE_ALREADY_ATTEMPTED');
      await lease.assertHeld();
      const proof = failed ?? archive(image);
      if (!failed && !validReceipt(proof, image)) throw fail('INVALID_ARCHIVE_RECEIPT');
      state = await inspect();
      if (failed ? !equal(failed, await failedCandidate()) : !state.images.some(x => equal(image, x))) throw fail('CANDIDATE_CHANGED');
      before = measure();
      if (before.shortfall_bytes === 0) return;
      const attempt = { status: 'attempted', request, before, ...(failed ? { failed } : { archive: proof }), attempted_at: new Date().toISOString() };
      await store.save('release-archive.json', attempt, lease);
      if (failed) await docker.removeFailed(image, lease);
      else await docker.removeArchivedTag(image, lease);
      state = await inspect();
      before = await settle(attempt);
    }
  });
}

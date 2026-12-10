import { execFile } from 'node:child_process';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { authorMissingCases, authorFailureExitCode, postReviewedCases, readCaseRegistration } from './poteto-qa-author.mjs';
import { createReadOnlyQaSession } from './poteto-qa-codex.mjs';
import { CECELIA_QA_REPO } from './poteto-qa-cases.mjs';
import launcherPolicy from './coding-runner.cjs';
import { createPotetoQaLedger, runManagedPotetoQa, runManagedToonflowPostMerge } from './poteto-qa-ledger.mjs';
import { createPotetoQaStageStore, POTETO_QA_STAGE_ROOT, POTETO_QA_STAGE_PUBLIC_KEY } from './poteto-qa-stage-store.mjs';
import { reviewQaStage } from './poteto-qa-stage-review.mjs';

const reviewKeyFile = '/usr/local/etc/cecelia/poteto-qa-case-review-key.pem';

function protectedFile(file, { limit = 65536, publicRead = false } = {}) {
  launcherPolicy.requireProtectedParents(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    const trustedOwner = publicRead ? stat.uid === 0 : [0, process.getuid()].includes(stat.uid);
    if (!stat.isFile() || stat.nlink !== 1 || !trustedOwner || stat.mode & (publicRead ? 0o022 : 0o077) || stat.size > limit) {
      throw new Error('poteto_qa_profile_unprotected');
    }
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}

export function createIsolatedProbe(profile, policy = launcherPolicy) {
  const launcher = policy.loadCodingLauncher(profile, { requireRelease: true });
  if (!launcher) throw new Error('poteto_qa_probe_unconfigured');
  return async request => {
    policy.verifiedLauncher(launcher.launcher, launcher.launcherSha256, launcher.launcherUid,
      launcher.releaseArtifacts);
    return new Promise((resolve, reject) => {
      const child = execFile(launcher.launcher, [], {
        env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', LANG: 'C.UTF-8' },
        timeout: 90000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      }, (error, stdout, stderr) => {
        if (error) {
          const reason = String(stderr ?? '').trim();
          reject(new Error(/^poteto_qa_probe_[a-z_]+$/.test(reason)
            ? reason : 'poteto_qa_probe_failed'));
          return;
        }
        try {
          const report = JSON.parse(stdout);
          report.observations = report.observations.map(item => ({ ...item, bytes: Buffer.from(item.bytes, 'base64') }));
          resolve(report);
        } catch { reject(new Error('poteto_qa_probe_unconfirmed')); }
      });
      child.stdin.once('error', () => reject(new Error('poteto_qa_probe_input_failed')));
      child.stdin.end(JSON.stringify(request));
    });
  };
}

export async function launchPotetoQa(pin, profileFile) {
  const profile = JSON.parse(protectedFile(profileFile));
  const ledger = { brainUrl: profile.brain_url, brainToken: protectedFile(profile.brain_token_file).trim(),
    githubToken: protectedFile(profile.github_token_file).trim() };
  const codex = { actor: profile.actor, codexBin: profile.codex_bin, codexAuth: profile.codex_auth,
    model: profile.model, scratchRoot: profile.scratch_root };
  const taskLedger = createPotetoQaLedger(ledger);
  const runJudge = createReadOnlyQaSession(codex);
  const scopedStages = pin.repo === CECELIA_QA_REPO;
  const legacyAfterMerge = scopedStages ? [] : profile.after_merge ?? [];
  let reviewed = false;
  const readStageApproval = async context => {
    if (!scopedStages || !context.stagePending.length) return null;
    const publicKey = createPublicKey(protectedFile(POTETO_QA_STAGE_PUBLIC_KEY, { publicRead: true }));
    const store = createPotetoQaStageStore({ root: POTETO_QA_STAGE_ROOT, publicKey });
    const saved = store.read(context);
    if (saved || reviewed) return saved;
    reviewed = true;
    const task = await taskLedger.readTask(pin.task_id);
    let approved;
    try {
      approved = await reviewQaStage(context, {
        intent: task.result.coding_pathway_selection.intent,
        reviewer: codex.actor,
        reviewKey: createPrivateKey(protectedFile(reviewKeyFile)),
        runJudge, readCase: readCaseRegistration,
        registerStage: envelope => postReviewedCases(envelope, '/v1/stage'),
      });
    } catch (error) {
      const concurrent = store.read(context);
      if (concurrent) return concurrent;
      if (error?.authorExitCode === 89
        || ['poteto_qa_codex_process_failed', 'poteto_qa_codex_stdin_failed'].includes(error?.message)) return null;
      throw error;
    }
    const readback = store.read(context);
    if (approved && approved.receipt_sha256 !== readback?.receipt_sha256) {
      throw Error('poteto_qa_stage_registration_unconfirmed');
    }
    return readback;
  };
  if (pin.phase === 'case-author') {
    const reviewKey = createPrivateKey(protectedFile(reviewKeyFile));
    return authorMissingCases(pin, {ledger:taskLedger,runJudge,
      reviewKey,afterMerge:legacyAfterMerge,readStageApproval});
  }
  if (pin.phase !== undefined && pin.phase !== 'post-merge') throw new Error('poteto_qa_phase_invalid');
  const signingKey = createPrivateKey(protectedFile(profile.signing_key_file));
  codex.readIsolatedEvidence = createIsolatedProbe(profile.probe_profile);
  if (pin.phase === 'post-merge') {
    await runManagedToonflowPostMerge(pin, { ledger, signingKey, codex });
    return { status: 'recorded', ...pin };
  }
  const task = await taskLedger.readTask(pin.task_id);
  const { acceptance, intent } = task.result.coding_pathway_selection;
  const afterMerge = legacyAfterMerge.filter(criterion => acceptance.includes(criterion));
  const formatStageInput = pending => JSON.stringify({ intent, acceptance, after_merge: pending });
  await runManagedPotetoQa({ pin, stdin: formatStageInput(afterMerge), afterMerge, formatStageInput },
    { ledger, signingKey, codex, readStageApproval });
  return { status: 'recorded', ...pin };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let authorPhase = false;
  try {
    const input = fs.readFileSync(process.argv[3], 'utf8');
    if (input.length > 4096) throw new Error('poteto_qa_pin_oversized');
    const pin = JSON.parse(input);
    authorPhase = pin.phase === 'case-author';
    const result = await launchPotetoQa(pin, process.argv[2]);
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    const reason = String(error?.message ?? '');
    process.stderr.write(`${/^poteto_qa_(?:probe_[a-z_]+|coverage_missing|pending_not_approved)$/.test(reason)
      ? reason : 'poteto_qa_not_verified'}\n`);
    // The managed worker signs the exit code in its independent-run receipt.
    process.exitCode = authorPhase ? authorFailureExitCode(error) : reason === 'poteto_qa_probe_coverage_missing' ? 78 : 1;
  }
}

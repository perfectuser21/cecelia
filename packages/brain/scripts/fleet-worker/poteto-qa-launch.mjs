import { execFile } from 'node:child_process';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { authorMissingCases, authorFailureExitCode, readCaseRegistration } from './poteto-qa-author.mjs';
import { createReadOnlyQaSession } from './poteto-qa-codex.mjs';
import { CECELIA_QA_REPO } from './poteto-qa-cases.mjs';
import launcherPolicy from './coding-runner.cjs';
import { createPotetoQaLedger, runManagedPotetoQa, runManagedToonflowPostMerge } from './poteto-qa-ledger.mjs';
import { createPotetoQaStageStore, POTETO_QA_STAGE_ROOT, POTETO_QA_STAGE_PUBLIC_KEY } from './poteto-qa-stage-store.mjs';
import { reviewAndReadQaStage } from './poteto-qa-stage-review.mjs';
import { submitStageApproval } from './poteto-qa-stage-submit.mjs';

const LIVE_AGENTS_PUBLIC_KEY = '/usr/local/etc/cecelia/poteto-qa-live-agents-public.pem';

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

function createProtectedProbe(profile, policy, { timeout, parse }) {
  const launcher = policy.loadCodingLauncher(profile, { requireRelease: true });
  if (!launcher) throw new Error('poteto_qa_probe_unconfigured');
  return async request => {
    policy.verifiedLauncher(launcher.launcher, launcher.launcherSha256, launcher.launcherUid,
      launcher.releaseArtifacts);
    return new Promise((resolve, reject) => {
      const child = execFile(launcher.launcher, [], {
        env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', LANG: 'C.UTF-8' },
        timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      }, (error, stdout, stderr) => {
        if (error) {
          const reason = String(stderr ?? '').trim();
          reject(new Error(/^poteto_qa_probe_[a-z_]+$/.test(reason)
            ? reason : 'poteto_qa_probe_failed'));
          return;
        }
        try {
          resolve(parse(JSON.parse(stdout)));
        } catch { reject(new Error('poteto_qa_probe_unconfirmed')); }
      });
      child.stdin.once('error', () => reject(new Error('poteto_qa_probe_input_failed')));
      child.stdin.end(JSON.stringify(request));
    });
  };
}

export function createIsolatedProbe(profile, policy = launcherPolicy) {
  return createProtectedProbe(profile, policy, { timeout: 90000, parse: report => ({
    ...report, observations: report.observations.map(item => ({ ...item, bytes: Buffer.from(item.bytes, 'base64') })),
  }) });
}

export function createLiveAgentsRunner(profile, policy = launcherPolicy) {
  return createProtectedProbe(profile, policy, { timeout: 240000, parse: report => {
    if (!report || Object.keys(report).sort().join(',') !== 'challengeDigest,envelope'
      || typeof report.challengeDigest !== 'string' || !/^[a-f0-9]{64}$/.test(report.challengeDigest)
      || typeof report.envelope?.body !== 'string' || typeof report.envelope?.signature !== 'string') {
      throw Error('poteto_qa_live_agents_report_invalid');
    }
    return report;
  } });
}

export async function launchPotetoQa(pin, profileFile) {
  const profile = JSON.parse(protectedFile(profileFile));
  const ledger = { brainUrl: profile.brain_url, brainToken: protectedFile(profile.brain_token_file).trim(),
    githubToken: protectedFile(profile.github_token_file).trim() };
  const codex = { actor: profile.actor, codexBin: profile.codex_bin, codexAuth: profile.codex_auth,
    model: profile.model, scratchRoot: profile.scratch_root };
  const liveAgentsVerifier = pin.repo === CECELIA_QA_REPO && profile.live_agents_profile
    ? { run: createLiveAgentsRunner(profile.live_agents_profile),
      publicKey: createPublicKey(protectedFile(LIVE_AGENTS_PUBLIC_KEY, { publicRead: true })) }
    : undefined;
  const readStoredStage = context => {
    if (!context.stagePending.length) return null;
    const publicKey = createPublicKey(protectedFile(POTETO_QA_STAGE_PUBLIC_KEY, { publicRead: true }));
    return createPotetoQaStageStore({ root: POTETO_QA_STAGE_ROOT, publicKey }).read(context);
  };
  if (pin.phase === 'case-author') {
    const reviewKey = createPrivateKey(protectedFile('/usr/local/etc/cecelia/poteto-qa-case-review-key.pem'));
    const runJudge = createReadOnlyQaSession(codex);
    let reviewAttempted = false;
    const readStageApproval = pin.repo === CECELIA_QA_REPO ? async (context, intent) => {
      const previous = readStoredStage(context);
      if (previous || reviewAttempted || !context.stagePending.length) return previous;
      reviewAttempted = true;
      return reviewAndReadQaStage(context, {
        intent, reviewer: codex.actor, reviewKey, runJudge, readCase: readCaseRegistration,
        registerStage: submitStageApproval, readStageApproval: readStoredStage,
      });
    } : undefined;
    return authorMissingCases(pin, {ledger:createPotetoQaLedger(ledger),runJudge,
      reviewKey,afterMerge:profile.after_merge ?? [],readStageApproval,
      managedLiveAgents: Boolean(liveAgentsVerifier) });
  }
  if (pin.phase !== undefined && pin.phase !== 'post-merge') throw new Error('poteto_qa_phase_invalid');
  const signingKey = createPrivateKey(protectedFile(profile.signing_key_file));
  codex.readIsolatedEvidence = createIsolatedProbe(profile.probe_profile);
  if (pin.phase === 'post-merge') {
    await runManagedToonflowPostMerge(pin, { ledger, signingKey, codex });
    return { status: 'recorded', ...pin };
  }
  const task = await createPotetoQaLedger(ledger).readTask(pin.task_id);
  const { acceptance, intent } = task.result.coding_pathway_selection;
  const afterMerge = (profile.after_merge ?? []).filter(criterion => acceptance.includes(criterion));
  const formatStageInput = pending => JSON.stringify({ intent, acceptance, after_merge: pending });
  const readStageApproval = pin.repo === CECELIA_QA_REPO ? readStoredStage : undefined;
  await runManagedPotetoQa({ pin, stdin: formatStageInput(afterMerge), afterMerge, formatStageInput },
    { ledger, signingKey, codex, readStageApproval, liveAgentsVerifier });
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

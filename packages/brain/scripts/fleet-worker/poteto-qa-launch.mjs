import { execFile } from 'node:child_process';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { hasCompleteCodingPathwayEvidence, readCodingSelection } from '../../src/lib/coding-pathway-completion.js';
import { authorMissingCases, authorFailureExitCode, readCaseRegistration } from './poteto-qa-author.mjs';
import { createReadOnlyQaSession } from './poteto-qa-codex.mjs';
import { CECELIA_QA_REPO } from './poteto-qa-cases.mjs';
import { manifestHasQaCase, readCaseAuthorQaManifest } from './poteto-qa-probe.mjs';
import launcherPolicy from './coding-runner.cjs';
import { createPotetoQaLedger, runManagedPotetoQa, runManagedToonflowPostMerge } from './poteto-qa-ledger.mjs';
import { createPotetoQaStageStore, POTETO_QA_STAGE_ROOT, POTETO_QA_STAGE_PUBLIC_KEY } from './poteto-qa-stage-store.mjs';
import { createStageDecisionJournal, POTETO_QA_STAGE_DECISION_ROOT } from './poteto-qa-stage-decision.mjs';
import { createStageDecisionOutbox } from './poteto-qa-stage-outbox.mjs';
import { readApplicableStage, sampleProtectedStage } from './poteto-qa-stage-sampling.mjs';
import { usesScopedQaStage } from './poteto-qa-issuer.mjs';
import { reviewAndReadQaStage } from './poteto-qa-stage-review.mjs';
import { submitStageApproval, submitStageDecision } from './poteto-qa-stage-submit.mjs';

const reviewKeyFile = '/usr/local/etc/cecelia/poteto-qa-case-review-key.pem';

export function protectedFile(file, { limit = 65536, publicRead = false } = {}) {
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

async function launchRecoveryQa(pin, profile) {
  if (typeof profile.recovery_token_file !== 'string' || !profile.recovery_token_file) {
    throw Error('poteto_qa_recovery_config_invalid');
  }
  const { runManagedToonflowRecoveryQa } = await import('./poteto-qa-recovery.mjs');
  const { createPotetoQaRunRevision } = await import('./poteto-qa-codex.mjs');
  return runManagedToonflowRecoveryQa(pin, {
    brainUrl: profile.recovery_brain_url ?? profile.brain_url,
    workerToken: protectedFile(profile.recovery_token_file).trim(),
    actor: profile.actor,
    signingKey: createPrivateKey(protectedFile(profile.signing_key_file)),
    runRevision: createPotetoQaRunRevision({
      actor: profile.actor, codexBin: profile.codex_bin, codexAuth: profile.codex_auth,
      model: profile.model, scratchRoot: profile.scratch_root, readIsolatedEvidence: createIsolatedProbe(profile.probe_profile),
    }),
  });
}

export function directCliProfile(pin, pending, readManifest = readCaseAuthorQaManifest) {
  if (pin.repo !== CECELIA_QA_REPO || pending.length) return null;
  const driver = readManifest(pin.repo);
  if (pin.phase !== undefined || driver?.repo !== pin.repo
    || typeof driver.image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(driver.image)) {
    throw Error('direct_qa_scope_mismatch');
  }
  return { repo: pin.repo, image: driver.image };
}

export async function launchPotetoQa(pin, profileFile) {
  if (pin?.phase === 'recovery-preflight' && process.getuid() !== 0) throw Error('poteto_qa_recovery_root_required');
  const profile = JSON.parse(protectedFile(profileFile));
  if (pin?.phase === 'recovery-preflight') return launchRecoveryQa(pin, profile);
  const ledger = { brainUrl: profile.brain_url, brainToken: protectedFile(profile.brain_token_file).trim(),
    githubToken: protectedFile(profile.github_token_file).trim() };
  const codex = { actor: profile.actor, codexBin: profile.codex_bin, codexAuth: profile.codex_auth,
    model: profile.model, scratchRoot: profile.scratch_root };
  const scoped = usesScopedQaStage(pin);
  const legacyAfterMerge = scoped ? [] : profile.after_merge ?? [];
  const stageKey = () => createPublicKey(protectedFile(POTETO_QA_STAGE_PUBLIC_KEY, { publicRead: true }));
  const readStoredStage = context => {
    if (!context.stagePending.length) return null;
    return createPotetoQaStageStore({ root: POTETO_QA_STAGE_ROOT, publicKey: stageKey() }).read(context);
  };
  const stageReader = (reviewKey, runJudge, intent) => {
    let reviewAttempted = false;
    return scoped ? async (context, authorIntent) => {
      if (!context.stagePending.length) return null;
      if (context.identity.repo !== pin.repo) throw Error('poteto_qa_stage_repo_mismatch');
      if (pin.repo !== CECELIA_QA_REPO) {
        const stored = readStoredStage(context);
        if (stored || reviewAttempted) return stored;
        reviewAttempted = true;
        try {
          return await reviewAndReadQaStage(context, {
            intent: authorIntent ?? intent, reviewer: codex.actor, reviewKey: reviewKey ?? createPrivateKey(protectedFile(reviewKeyFile)),
            runJudge: runJudge ?? createReadOnlyQaSession(codex), readCase: readCaseRegistration,
            registerStage: submitStageApproval, readStageApproval: readStoredStage,
          });
        } catch (error) {
          if (pin.phase !== 'case-author' && ['qa_stage_submit_unavailable', 'qa_stage_submit_registration_unconfirmed',
            'poteto_qa_codex_process_failed', 'poteto_qa_codex_stdin_failed'].includes(error?.message)) return null;
          throw error;
        }
      }
      const local = readCaseAuthorQaManifest(pin.repo);
      const readCase = key => readCaseRegistration(key) ?? manifestHasQaCase(local, key);
      const options = { readCase, readStageApproval: readStoredStage,
        journal: createStageDecisionJournal({ root: POTETO_QA_STAGE_DECISION_ROOT, publicKey: stageKey() }) };
      const previous = readApplicableStage(context, options);
      if (previous || reviewAttempted) return previous;
      reviewAttempted = true;
      return sampleProtectedStage(context, {
        ...options, outbox: createStageDecisionOutbox({ publicKey: stageKey() }),
        intent: authorIntent ?? intent, reviewer: codex.actor, reviewKey: reviewKey ?? createPrivateKey(protectedFile(reviewKeyFile)),
        runJudge: runJudge ?? createReadOnlyQaSession(codex), allowInitialEmpty: pin.phase === 'case-author', submit: submitStageDecision,
      });
    } : undefined;
  };
  const readTask = () => createPotetoQaLedger(ledger).readTask(pin.task_id);
  const pending = task => hasCompleteCodingPathwayEvidence(task) ? []
    : task.result?.coding_pathway_stage_verification?.pending_criteria ?? [];
  if (pin.phase === 'case-author') {
    if (pin.repo === CECELIA_QA_REPO && !pending(await readTask()).length) throw Error('poteto_qa_phase_invalid');
    const reviewKey = createPrivateKey(protectedFile(reviewKeyFile));
    const runJudge = createReadOnlyQaSession(codex);
    return authorMissingCases(pin, {ledger:createPotetoQaLedger(ledger),runJudge,
      reviewKey,afterMerge:legacyAfterMerge,readStageApproval:stageReader(reviewKey, runJudge)});
  }
  if (pin.phase !== undefined && pin.phase !== 'post-merge') throw new Error('poteto_qa_phase_invalid');
  const signingKey = createPrivateKey(protectedFile(profile.signing_key_file));
  codex.readIsolatedEvidence = createIsolatedProbe(profile.probe_profile);
  if (pin.phase === 'post-merge') {
    await runManagedToonflowPostMerge(pin, { ledger, signingKey, codex });
    return { status: 'recorded', ...pin };
  }
  const task = await readTask();
  const selection = readCodingSelection(task.result?.coding_pathway_selection);
  if (!selection) throw new Error('poteto_qa_selection_invalid');
  const { acceptance, intent } = selection;
  const afterMerge = legacyAfterMerge.filter(criterion => acceptance.includes(criterion));
  const direct = directCliProfile(pin, pending(task));
  let directCli;
  if (direct) {
    const { runDirectSession } = await import('./poteto-qa-direct-session.mjs');
    directCli = { image: direct.image, runSession: request => runDirectSession(request, profile) };
  }
  const formatStageInput = pending => JSON.stringify({ intent, acceptance, after_merge: pending });
  await runManagedPotetoQa({ pin, stdin: formatStageInput(afterMerge), afterMerge, formatStageInput },
    { ledger, signingKey, codex, directCli, readStageApproval: stageReader(undefined, undefined, intent) });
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

import { execFile } from 'node:child_process';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { authorMissingCases, authorFailureDiagnostic, authorFailureExitCode, postReviewedCases, readCaseRegistration } from './poteto-qa-author.mjs';
import { createReadOnlyQaSession } from './poteto-qa-codex.mjs';
import { CECELIA_QA_REPO } from './poteto-qa-cases.mjs';
import launcherPolicy from './coding-runner.cjs';
import { createPotetoQaLedger, runManagedPotetoQa, runManagedToonflowPostMerge } from './poteto-qa-ledger.mjs';
import { createPotetoQaStageStore, POTETO_QA_STAGE_ROOT, POTETO_QA_STAGE_PUBLIC_KEY } from './poteto-qa-stage-store.mjs';
import { reviewAndReadQaStage } from './poteto-qa-stage-review.mjs';
import { submitStageApproval } from './poteto-qa-stage-submit.mjs';
import { createRegistrarRouteGuard, loadScopedRegistrar, registrarInstanceArgument } from './poteto-qa-registrar-service.mjs';

const LIVE_AGENTS_PUBLIC_KEY = '/usr/local/etc/cecelia/poteto-qa-live-agents-public.pem';
const LIVE_AGENTS_SETTINGS = '/usr/local/etc/cecelia/poteto-qa-live-agents/runtime.json';
const LIVE_AGENTS_ENTRY = fileURLToPath(new URL('./poteto-qa-live-agents-run.mjs', import.meta.url));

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

function runProbe(executable, args, request, { timeout, parse, reasonPattern }) {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, args, {
      env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: '/var/empty' },
      timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const reason = String(stderr ?? '').trim();
        reject(new Error(reasonPattern.test(reason) ? reason : 'poteto_qa_probe_failed'));
        return;
      }
      try {
        resolve(parse(JSON.parse(stdout)));
      } catch { reject(new Error('poteto_qa_probe_unconfirmed')); }
    });
    child.stdin.once('error', () => reject(new Error('poteto_qa_probe_input_failed')));
    child.stdin.end(JSON.stringify(request));
  });
}

export function createIsolatedProbe(profile, policy = launcherPolicy) {
  const launcher = policy.loadCodingLauncher(profile, { requireRelease: true });
  if (!launcher) throw new Error('poteto_qa_probe_unconfigured');
  return async request => {
    policy.verifiedLauncher(launcher.launcher, launcher.launcherSha256, launcher.launcherUid, launcher.releaseArtifacts);
    return runProbe(launcher.launcher, [], request, { timeout: 90_000,
      reasonPattern: /^poteto_qa_probe_[a-z_]+$/u, parse: report => ({
        ...report, observations: report.observations.map(item => ({ ...item, bytes: Buffer.from(item.bytes, 'base64') })),
      }) });
  };
}

export function createLiveAgentsRunner(entry = LIVE_AGENTS_ENTRY, verify = file => protectedFile(file, { publicRead: true })) {
  return async request => {
    verify(entry);
    return runProbe(process.execPath, ['--no-addons', '--no-global-search-paths', entry], request, {
      timeout: 360_000, reasonPattern: /^poteto_qa_live_agents_[a-z_]+$/u, parse: report => {
        if (!report || Object.keys(report).sort().join(',') !== 'challengeDigest,envelope'
          || typeof report.challengeDigest !== 'string' || !/^[a-f0-9]{64}$/.test(report.challengeDigest)
          || typeof report.envelope?.body !== 'string' || typeof report.envelope?.signature !== 'string') {
          throw Error('poteto_qa_live_agents_report_invalid');
        }
        return report;
      },
    });
  };
}

function liveAgentsEnabled() {
  try { protectedFile(LIVE_AGENTS_SETTINGS, { publicRead: true }); }
  catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
  return true;
}

export function scopedRegistrarSubmission(instanceId, pin, profileFile, {
  releaseRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..'),
  readProtected = file => Buffer.from(protectedFile(file, { publicRead: true })),
  readIssuer = file => Buffer.from(protectedFile(file)), now, socketDirectory,
} = {}) {
  if (!pin || (pin.phase !== 'case-author' && pin.phase !== undefined)) throw Error('qa_registrar_instance_invalid');
  const instance = loadScopedRegistrar(instanceId, releaseRoot, { readProtected, readIssuer, socketDirectory });
  const authorize = createRegistrarRouteGuard({ ...instance, releaseRoot, readProtected, readIssuer,
    instance, launcherIssuerPath: profileFile, now });
  if (pin.phase === undefined) {
    const verify = () => authorize('/v1/verify', pin);
    verify();
    return { verify };
  }
  authorize('/v1/register', pin);
  return {
    register(envelope) {
      authorize('/v1/register', pin);
      return postReviewedCases(envelope, instance.socketPath);
    },
    registerStage(envelope) {
      authorize('/v1/stage', pin);
      return submitStageApproval(envelope, instance.socketPath);
    },
  };
}

export async function launchPotetoQa(pin, profileFile, instanceId) {
  const scoped = instanceId === undefined ? undefined : scopedRegistrarSubmission(instanceId, pin, profileFile);
  const profile = JSON.parse(protectedFile(profileFile, { publicRead: Boolean(scoped) }));
  const ledger = { brainUrl: profile.brain_url, brainToken: protectedFile(profile.brain_token_file).trim(),
    githubToken: protectedFile(profile.github_token_file).trim() };
  const codex = { actor: profile.actor, codexBin: profile.codex_bin, codexAuth: profile.codex_auth,
    model: profile.model, scratchRoot: profile.scratch_root };
  const liveAgentsVerifier = pin.repo === CECELIA_QA_REPO && liveAgentsEnabled()
    ? { run: createLiveAgentsRunner(),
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
        registerStage: scoped?.registerStage ?? submitStageApproval, readStageApproval: readStoredStage,
      });
    } : undefined;
    return authorMissingCases(pin, {ledger:createPotetoQaLedger(ledger),runJudge,
      reviewKey,afterMerge:profile.after_merge ?? [],readStageApproval, register: scoped?.register,
      managedLiveAgents: Boolean(liveAgentsVerifier) });
  }
  if (pin.phase !== undefined && pin.phase !== 'post-merge') throw new Error('poteto_qa_phase_invalid');
  const signingKey = createPrivateKey(protectedFile(profile.signing_key_file));
  const runIsolatedProbe = createIsolatedProbe(profile.probe_profile);
  codex.readIsolatedEvidence = scoped ? request => {
    scoped.verify();
    return runIsolatedProbe(request);
  } : runIsolatedProbe;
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
    { ledger, signingKey, codex, readStageApproval, liveAgentsVerifier, authorize: scoped?.verify });
  return { status: 'recorded', ...pin };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let authorPhase = false;
  try {
    const input = fs.readFileSync(process.argv[3], 'utf8');
    if (input.length > 4096) throw new Error('poteto_qa_pin_oversized');
    const pin = JSON.parse(input);
    authorPhase = pin.phase === 'case-author';
    const instanceId = registrarInstanceArgument(process.argv.slice(4));
    const result = await launchPotetoQa(pin, process.argv[2], instanceId);
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    const reason = String(error?.message ?? '');
    process.stderr.write(`${/^poteto_qa_(?:probe_[a-z_]+|coverage_missing|pending_not_approved)$/.test(reason)
      ? reason : 'poteto_qa_not_verified'}\n`);
    const diagnostic = authorPhase ? authorFailureDiagnostic(error) : null;
    if (diagnostic) {
      // Older supervisors do not open fd 4. Diagnostics must not change the exit code.
      try { fs.writeSync(4, JSON.stringify(diagnostic) + '\n'); } catch {}
    }
    // The managed worker signs the exit code in its independent-run receipt.
    process.exitCode = authorPhase ? authorFailureExitCode(error) : reason === 'poteto_qa_probe_coverage_missing' ? 78 : 1;
  }
}

import { execFile } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import launcherPolicy from './coding-runner.cjs';
import { createPotetoQaLedger, runManagedPotetoQa, runManagedToonflowPostMerge } from './poteto-qa-ledger.mjs';

function protectedFile(file, limit = 65536) {
  launcherPolicy.requireProtectedParents(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || ![0, process.getuid()].includes(stat.uid) || stat.mode & 0o077 || stat.size > limit) {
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

export async function launchPotetoQa(pin, profileFile) {
  if (pin?.phase === 'recovery-preflight' && process.getuid() !== 0) throw Error('poteto_qa_recovery_root_required');
  const profile = JSON.parse(protectedFile(profileFile));
  if (pin?.phase === 'recovery-preflight') return launchRecoveryQa(pin, profile);
  const ledger = { brainUrl: profile.brain_url, brainToken: protectedFile(profile.brain_token_file).trim(),
    githubToken: protectedFile(profile.github_token_file).trim() };
  const signingKey = createPrivateKey(protectedFile(profile.signing_key_file));
  const codex = { actor: profile.actor, codexBin: profile.codex_bin, codexAuth: profile.codex_auth,
    model: profile.model, scratchRoot: profile.scratch_root, readIsolatedEvidence: createIsolatedProbe(profile.probe_profile) };
  if (pin.phase === 'post-merge') {
    await runManagedToonflowPostMerge(pin, { ledger, signingKey, codex });
    return { status: 'recorded', ...pin };
  }
  if (pin.phase !== undefined) throw new Error('poteto_qa_phase_invalid');
  const task = await createPotetoQaLedger(ledger).readTask(pin.task_id);
  const { acceptance, intent } = task.result.coding_pathway_selection;
  const afterMerge = (profile.after_merge ?? []).filter(criterion => acceptance.includes(criterion));
  const stdin = JSON.stringify({ intent, acceptance, after_merge: afterMerge });
  await runManagedPotetoQa({ pin, stdin, afterMerge }, { ledger, signingKey, codex });
  return { status: 'recorded', ...pin };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const input = fs.readFileSync(process.argv[3], 'utf8');
    if (input.length > 4096) throw new Error('poteto_qa_pin_oversized');
    const result = await launchPotetoQa(JSON.parse(input), process.argv[2]);
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    const reason = String(error?.message ?? '');
    process.stderr.write(`${/^poteto_qa_(?:probe_[a-z_]+|coverage_missing|pending_not_approved)$/.test(reason)
      ? reason : 'poteto_qa_not_verified'}\n`);
    // The managed worker signs the exit code in its independent-run receipt.
    process.exitCode = ['poteto_qa_probe_coverage_missing', 'poteto_qa_probe_criteria_untrusted'].includes(reason) ? 78 : 1;
  }
}

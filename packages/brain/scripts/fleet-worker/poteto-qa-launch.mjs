import { execFile } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { authorMissingCases } from './poteto-qa-author.mjs';
import { createReadOnlyQaSession } from './poteto-qa-codex.mjs';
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

export async function launchPotetoQa(pin, profileFile) {
  const profile = JSON.parse(protectedFile(profileFile));
  const ledger = { brainUrl: profile.brain_url, brainToken: protectedFile(profile.brain_token_file).trim(),
    githubToken: protectedFile(profile.github_token_file).trim() };
  const codex = { actor: profile.actor, codexBin: profile.codex_bin, codexAuth: profile.codex_auth,
    model: profile.model, scratchRoot: profile.scratch_root };
  if (pin.phase === 'case-author') {
    const reviewKey = createPrivateKey(protectedFile('/usr/local/etc/cecelia/poteto-qa-case-review-key.pem'));
    return authorMissingCases(pin, {ledger:createPotetoQaLedger(ledger),runJudge:createReadOnlyQaSession(codex),
      reviewKey,afterMerge:profile.after_merge ?? []});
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
  const stdin = JSON.stringify({ intent, acceptance, after_merge: afterMerge });
  await runManagedPotetoQa({ pin, stdin, afterMerge }, { ledger, signingKey, codex });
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
    const transient = /(?:unavailable|process_failed|stdin_failed)$/.test(reason)
      || ['ENOENT','ECONNREFUSED','ECONNRESET','ETIMEDOUT','EPIPE','ABORT_ERR'].includes(error?.code)
      || ['AbortError','TimeoutError','TypeError'].includes(error?.name);
    process.exitCode = authorPhase && transient ? 75 : reason === 'poteto_qa_probe_coverage_missing' ? 78 : 1;
  }
}

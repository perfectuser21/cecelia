import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeCodexAuth } from '../coding-workflow/lib/codex-auth.mjs';
import { prepareCodexSession } from '../coding-workflow/lib/codex-session.mjs';
import authorContract from './qa-author-contract.cjs';
import { potetoQaObservationDigest } from './poteto-qa-issuer.mjs';
import { stageDecisionSchema } from './poteto-qa-stage-review.mjs';

const sha256 = input => createHash('sha256').update(input).digest('hex');

function runCodex(session, cwd, env, timeout) {
  const stdin = Buffer.from(session.stdin, 'utf8');
  return new Promise((resolve, reject) => {
    let finished = false;
    const child = execFile(session.bin, session.args, {
      cwd, env, timeout, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL',
    }, (error, stdout) => {
      if (error || !finished) reject(new Error('poteto_qa_codex_process_failed'));
      else resolve({ stdout, stdin_sha256: sha256(stdin) });
    });
    child.stdin.once('error', () => reject(new Error('poteto_qa_codex_stdin_failed')));
    child.stdin.end(stdin, () => { finished = true; });
  });
}

/**
 * 从候选不可写的发布版本调用。codexBin、scratchRoot、账户及其规范 actor 必须由可信部署固定；
 * 不接受任务覆盖。探针读回必须认证隔离执行器，不允许读取候选写入的凭证或在本进程执行候选。
 * 探针返回固定 repo/revision/qa_run_id/stdin_sha256 及有序 observations；只有通过位和摘要进入 Codex。
 */
export function createReadOnlyQaSession({ actor, codexBin, codexAuth, model, scratchRoot,
  timeoutMs = 120000 }) {
  const auth = normalizeCodexAuth(codexAuth);
  if (!auth || typeof actor !== 'string' || !actor.trim() || actor !== actor.trim()
    || !path.isAbsolute(codexBin ?? '') || !path.isAbsolute(scratchRoot ?? '')
    || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(model ?? '')
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) throw new Error('poteto_qa_codex_config_invalid');
  const root = fs.realpathSync(scratchRoot);
  const rootStat = fs.statSync(root);
  if (!rootStat.isDirectory() || rootStat.uid !== process.getuid() || (rootStat.mode & 0o777) !== 0o700) {
    throw new Error('poteto_qa_codex_scratch_unprotected');
  }
  const bin = fs.realpathSync(codexBin);
  if (!fs.statSync(bin).isFile()) throw new Error('poteto_qa_codex_config_invalid');
  fs.accessSync(bin, fs.constants.X_OK);
  return async (stdin, instructions, responseFormat) => {
    const sessionRoot = fs.mkdtempSync(path.join(root, 'poteto-qa-'));
    try {
      const cwd = path.join(sessionRoot, 'work'), home = path.join(sessionRoot, 'home');
      fs.mkdirSync(cwd, { mode: 0o700 });
      fs.mkdirSync(home, { mode: 0o700 });
      const nodeBin = path.dirname(fs.realpathSync(process.execPath));
      const env = { HOME: home, PATH: `${nodeBin}:/usr/bin:/bin`, LANG: 'C.UTF-8', TMPDIR: home };
      const session = prepareCodexSession({ cwd,
        env: { ...env, CODING_WF_CODEX_BIN: bin, CODING_WF_CODEX_MODEL: model },
        args: ['-p', stdin, '--disallowedTools', 'Bash'], nativeOptions: { access: 'judge', codexAuth: auth },
      });
      if (responseFormat?.directRequest) {
        const tool = fileURLToPath(new URL('./poteto-qa-direct-tool.mjs', import.meta.url));
        session.args.splice(-1, 0,
          '-c', `mcp_servers.direct.command=${JSON.stringify(process.execPath)}`,
          '-c', `mcp_servers.direct.args=${JSON.stringify([tool, responseFormat.directRequest])}`,
          '-c', 'mcp_servers.direct.tool_timeout_sec=150');
      }
      if (responseFormat==='case-review' || responseFormat==='case-material' || responseFormat==='stage-review') {
        const decision=responseFormat==='case-review' ? authorContract.caseReviewDecisionSchema(JSON.parse(stdin))
          : responseFormat==='case-material' ? authorContract.materialDecisionSchema(JSON.parse(stdin))
          : stageDecisionSchema(JSON.parse(stdin));
        const schema=path.join(sessionRoot,'decision-schema.json');
        fs.writeFileSync(schema,JSON.stringify(decision),{mode:0o600,flag:'wx'});
        session.args.splice(-1,0,'--output-schema',schema);
      }
      session.args.splice(-1, 0, '-c', `developer_instructions=${JSON.stringify(instructions)}`);
      return await runCodex(session, cwd, { ...env, ...session.env }, timeoutMs);
    } finally {
      fs.rmSync(sessionRoot, { recursive: true, force: true });
    }
  };
}

export function createPotetoQaRunRevision(options) {
  const {actor, readIsolatedEvidence} = options;
  if (typeof readIsolatedEvidence !== 'function') throw new Error('poteto_qa_codex_config_invalid');
  const runJudge = createReadOnlyQaSession(options);
  return async ({ repo, task_id, revision, candidate_revision, qa_run_id, qa_actor, stdin, criteria, f1_authority }) => {
    if (qa_actor !== actor) throw new Error('poteto_qa_codex_actor_mismatch');
    const stdin_sha256 = sha256(stdin);
    const report = await readIsolatedEvidence(Object.freeze({ repo, task_id, revision, candidate_revision,
      qa_run_id, stdin_sha256, stdin, criteria, ...(f1_authority && { f1_authority }) }));
    if (report?.repo !== repo || report.task_id !== task_id || report.revision !== revision
      || report.candidate_revision !== candidate_revision || report.qa_run_id !== qa_run_id
      || report.stdin_sha256 !== stdin_sha256 || !Array.isArray(report.observations)
      || report.observations.length !== criteria.length) throw new Error('poteto_qa_probe_binding_invalid');
    const observations = criteria.map(({ criterion }, index) => {
      const item = report.observations[index];
      if (item?.criterion !== criterion || typeof item.passed !== 'boolean' || !Buffer.isBuffer(item.bytes)
        || !item.bytes.length || typeof item.observation !== 'string' || !item.observation.trim()) {
        throw new Error('poteto_qa_probe_binding_invalid');
      }
      if (!(item.case_id === null || /^[a-z][a-z0-9-]{0,63}$/.test(item.case_id ?? ''))
        || item.case_pin?.kind !== 'sha256' || !/^[a-f0-9]{64}$/.test(item.case_pin.value ?? '')) {
        throw new Error('poteto_qa_probe_binding_invalid');
      }
      return { criterion, case_id: item.case_id, case_pin: item.case_pin,
        passed: item.passed, bytes: Buffer.from(item.bytes), observation: item.observation,
        ...(item.f1_layer && { f1_layer: structuredClone(item.f1_layer) }),
        ...(item.recipe && { recipe: item.recipe }) };
    });
    const binding = { actor, repo, revision, qa_run_id, stdin_sha256, observations };
    const manifest = { evidence_sha256: potetoQaObservationDigest(binding), checks: observations.map(item => item.passed) };
    const instructions = `Review the protected probe results in frozen criterion order. Do not use any tools. `
        + `Return only JSON with verdict (PASS, PASS+NOTES or FAIL), evidence_sha256 copied from the probe, `
        + `and notes if applicable. Probe: ${JSON.stringify(manifest)}`;
    const proof = await runJudge(stdin, instructions);
    return { ...binding, ...proof, provider:'codex', code:0 };
  };
}

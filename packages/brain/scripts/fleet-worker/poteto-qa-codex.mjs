import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeCodexAuth } from '../coding-workflow/lib/codex-auth.mjs';
import { prepareCodexSession } from '../coding-workflow/lib/codex-session.mjs';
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
      session.args.splice(-1, 0, '-c', `developer_instructions=${JSON.stringify(instructions)}`);
      return await runCodex(session, cwd, { ...env, ...session.env }, timeoutMs);
    } finally {
      fs.rmSync(sessionRoot, { recursive: true, force: true });
    }
  };
}

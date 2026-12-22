import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { runDirectCli } from './poteto-qa-direct-driver.mjs';

const tool = {
  name: 'compare_cli',
  description: '用同样的参数和标准输入分别实跑基线与候选的用户入口。请选择仓内 JS 文件作为入口。',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['entry', 'args', 'stdin'],
    properties: { evaluate: { type: 'string', description: '可选的独立 Node 操作，target 已导入选定模块。' },
      entry: { type: 'string' }, args: { type: 'array', items: { type: 'string' } }, stdin: { type: 'string' } },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export async function compareCli({ repoDir, image, entry, pin, runId }, { entry: selected, args, stdin, evaluate }, run = runDirectCli) {
  if (entry !== undefined && selected !== undefined && entry !== selected) throw Error('direct_cli_operation_invalid');
  if (!Array.isArray(args) || args.some(arg => ['--help', '-h', '--version', '-V'].includes(arg))
    || (args.length === 1 && args[0] === 'help')) throw Error('direct_cli_operation_invalid');
  const operation = { entry: entry ?? selected, ...(evaluate !== undefined && { evaluate }), args: Object.freeze([...args]), stdin };
  Object.freeze(operation);
  const execute = async revision => {
    const { code, stdout, stderr } = await run({ repoDir, image, revision, operation });
    if (!Number.isInteger(code) || code < 0 || code >= 125 || typeof stdout !== 'string'
      || typeof stderr !== 'string' || !(stdout.trim() || stderr.trim())
      || Buffer.byteLength(stdout + stderr) > 8192) throw Error('direct_cli_evidence_invalid');
    return { revision, code, stdout, stderr };
  };
  const base = await execute(pin.base);
  const head = await execute(pin.head);
  const evidence = { runId, pin, image, operation, base, head };
  const digest = createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
  return { digest, evidence };
}

async function serve(file) {
  const config = JSON.parse(readFileSync(file, 'utf8'));
  let used = false;
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    const reply = response => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...response }) + '\n');
    if (method === 'initialize') {
      reply({ result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'direct-qa', version: '1.0.0' } } });
    } else if (method === 'ping') reply({ result: {} });
    else if (method === 'tools/list') reply({ result: { tools: [tool] } });
    else if (method === 'tools/call' && params.name === tool.name && !used) {
      used = true;
      try {
        const text = JSON.stringify(await compareCli(config, params.arguments));
        writeFileSync(file + '.receipt', text, { flag: 'wx', mode: 0o600 });
        reply({ result: { content: [{ type: 'text', text }] } });
      } catch {
        reply({ result: { isError: true, content: [{ type: 'text', text: '两版实跑未完成' }] } });
      }
    } else reply({ error: { code: -32601, message: 'unsupported' } });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await serve(process.argv[2]);

import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const mode = 'authorized_automation';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const receiptId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{40}$/;
const fields = ['mode', 'project-id', 'task-id', 'pr-number', 'head-sha', 'merge-sha', 'director-sha'];
const safeErrors = { AUTOMATION_NOT_AUTHORIZED: '未获自动读取授权。',
  AUTOMATION_POLICY_RESTRICTED: '任务策略限制自动读取。',
  CANDIDATE_MISMATCH: '指定候选与已授权候选不匹配。',
  DIRECTOR_VERSION_MISMATCH: 'Director 运行版本不匹配。' };

function readTarget(args) {
  const options = Object.fromEntries(fields.map(name => [name, { type: 'string', multiple: true }]));
  const { values } = parseArgs({ args, options });
  if (fields.some(name => values[name]?.length !== 1)) throw new Error('每个参数必须指定一次');
  const [grant, project_id, task_id, number, head_sha, merge_sha, director_sha] = fields.map(name => values[name][0]);
  if (grant !== mode || !uuid.test(project_id) || !uuid.test(task_id) ||
      !/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number)) ||
      ![head_sha, merge_sha, director_sha].every(value => sha.test(value))) {
    throw new Error('需要明确授权和完整候选身份');
  }
  return { project_id, task_id, automation: { pr_number: Number(number), head_sha, merge_sha, director_sha } };
}

function matches(actual, expected) {
  return Object.entries(expected).every(([key, value]) => actual?.[key] === value);
}

function receipt(rpc, { project_id, task_id, automation }) {
  const content = rpc?.result?.content;
  if (rpc?.jsonrpc === '2.0' && rpc.id === 1 && !('error' in rpc) && rpc.result?.isError === true &&
      Array.isArray(content) && content.length === 1 && content[0]?.type === 'text') {
    let code;
    try { code = JSON.parse(content[0].text)?.code; } catch { /* 统一处理未知响应 */ }
    if (typeof code === 'string' && Object.hasOwn(safeErrors, code)) {
      const error = new Error(safeErrors[code]);
      error.code = code;
      throw error;
    }
  }
  if (rpc?.jsonrpc !== '2.0' || rpc.id !== 1 || 'error' in rpc || rpc.result?.isError ||
      !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text') {
    throw new Error('无有效 MCP 结果');
  }
  const { task, result, delivery, receipt_id } = JSON.parse(content[0].text);
  const { head_sha, merge_sha, pr_number } = automation;
  const repo = 'perfectuser21/cecelia';
  const candidate = { task_id, repo, head_sha, pr_number, pr_state: 'OPEN',
    pr_url: 'https://github.com/' + repo + '/pull/' + pr_number };
  if (!matches(task, { id: task_id, project_id }) || !matches(result?.ship_candidate, candidate) ||
      !matches(result?.merge, { head_sha, merge_sha, pr_number }) || !matches(delivery, { ...automation, mode }) ||
      typeof receipt_id !== 'string' || !receiptId.test(receipt_id)) throw new Error('投递与候选不符');
  return { project_id, task_id, ...automation, receipt_id, mode };
}

export async function readDirectorResult(argv, env = process.env, request = fetch) {
  const target = readTarget(argv);
  const { DIRECTOR_MCP_URL: endpoint, DIRECTOR_ACCESS_SESSION: session } = env;
  if (!endpoint || !session || !/^[\w.-]+$/.test(session)) throw new Error('缺少有效的 Director 地址或 Access 会话');
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || endpoint !== url.origin + '/mcp') throw new Error('需要受信任的 HTTPS /mcp 地址');
  try {
    const response = await request(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Cookie: 'CF_Authorization=' + session },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'get_task_result', arguments: target } }),
    });
    if (response.status !== 200) throw new Error('读取失败');
    return receipt(await response.json(), target);
  } catch (error) {
    if (typeof error?.code === 'string' && Object.hasOwn(safeErrors, error.code)) {
      const safe = new Error(safeErrors[error.code]);
      safe.code = error.code;
      throw safe;
    }
    throw new Error('无法核实授权读取，请检查访问权限、候选和实际部署版本');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(JSON.stringify(await readDirectorResult(process.argv.slice(2))) + '\n');
  } catch (error) {
    const message = typeof error?.code === 'string' && Object.hasOwn(safeErrors, error.code)
      ? `${error.code}: ${safeErrors[error.code]}` : '无法核实授权读取，请检查访问权限、候选和实际部署版本。';
    process.stderr.write('未取得授权自动化投递回执。' + message + '\n');
    process.exitCode = 1;
  }
}

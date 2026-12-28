import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const repo = 'perfectuser21/cecelia';
const api = 'https://api.github.com/repos/' + repo;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const text = value => typeof value === 'string' && value.trim().length > 0;

const conflictDescriptions = new Map([
  ['CODING_MERGE_CANDIDATE_MISSING', 'P-Stack 原单未登记候选，请登记当前提交后重试'],
  ['CODING_MERGE_CANDIDATE_HEAD_MISMATCH', 'P-Stack 候选提交与 PR 不一致，请更新候选'],
  ['CODING_MERGE_GITHUB_MISMATCH', 'P-Stack 原单与 GitHub 核验结果不一致，请核对分支、基线和提交'],
  ['CODING_MERGE_INDEPENDENT_UNVERIFIED', 'P-Stack 独立验证未通过或缺失，请核对同版验收报告'],
  ['F1_CANDIDATE_IMPACT_UNAVAILABLE', 'P-Stack 无法确认 F1 影响范围，请核对快照和文件归属'],
  ['F1_AUTHORITY_UNAVAILABLE', 'P-Stack 无法确认 F1 权威来源，请核对来源版本和准入记录'],
]);

function requireMatch(condition, message) {
  if (!condition) throw Error(message);
}

// Mirror Brain's readCodingSelection for frozen tasks. CI checks out only this script.
function readSelection(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const has = key => Object.hasOwn(raw, key);
  const fields = [['playbook', 'play'], ['source_revision', 'upstream_sha'], ['acceptance', 'dod']];
  const modern = fields.filter(([key]) => has(key)).length;
  const legacy = fields.filter(([, key]) => has(key)).length;
  const [playbook, source_revision, acceptance] = fields.map(pair => raw[pair[modern ? 0 : 1]]);
  const feature = modern === 3 && legacy === 2 && raw.play === 'feature' &&
    playbook === raw.play && sha(raw.upstream_sha) && !has('dod');
  const original = has('original_executor');
  if (original) {
    if (!feature || ['actor', 'executor', 'DoD'].some(has) || !/^[0-9a-f]{64}$/.test(raw.playbook_sha256)) return null;
  } else if (modern && legacy) {
    const aliases = modern === 3 && legacy === 3 && fields.every(([a, b]) => isDeepStrictEqual(raw[a], raw[b]));
    const bugFix = modern === 3 && legacy === 1 && raw.play === 'Bug fix' && playbook === 'bug-fix';
    if (!aliases && !(has('DoD') && has('executor') && (bugFix || (feature && has('actor'))))) return null;
  }
  const actor = original ? raw.original_executor : has('actor') ? raw.actor : raw.executor?.actor;
  if (!text(actor) || (has('executor') && raw.executor?.actor !== actor) ||
      !text(raw.intent) || !text(playbook) || !sha(source_revision) ||
      !Array.isArray(acceptance) || !acceptance.length || !acceptance.every(text) ||
      new Set(acceptance).size !== acceptance.length ||
      (has('DoD') && !isDeepStrictEqual(raw.DoD, acceptance))) return null;
  return { actor, playbook, source_revision, acceptance };
}

function matchesReport(report, candidate, selection, pr) {
  if (!text(report?.verifier) || report.verifier.trim() === selection.actor.trim() ||
      !['PASS', 'PASS+NOTES'].includes(report.result) ||
      report.head_sha !== pr.head || report.base_sha !== pr.base ||
      !/^[0-9a-f]{64}$/.test(report.sha256)) return false;
  return selection.acceptance.some(key => {
    const digest = candidate.dod_evidence?.[key];
    if (!/^[0-9a-f]{64}$/.test(digest)) return false;
    if (digest === report.sha256) return true;
    const links = Object.hasOwn(candidate, 'dod_report_link') ? [candidate.dod_report_link] : candidate.dod_report_links;
    return Array.isArray(links) && links.some(link =>
      link?.criterion === key && link.original_sha256 === digest && link.report_sha256 === report.sha256 &&
      link.head_sha === pr.head && link.base_sha === pr.base && link.verifier === report.verifier);
  });
}

function matchesReceipt(receipt, pr) {
  const proof = receipt?.independent;
  return receipt?.verdict === 'pass' && receipt.repo === repo && receipt.pr === pr.number &&
    receipt.head === pr.head && uuid.test(receipt.task_id) && text(receipt.playbook) && sha(receipt.source_revision) &&
    (receipt.base === pr.base || proof?.base === pr.base) &&
    (receipt.base === undefined || receipt.base === pr.base) &&
    (proof?.base === undefined || proof.base === pr.base) &&
    (proof?.head === undefined || proof.head === pr.head) &&
    (proof?.head_sha === undefined || proof.head_sha === pr.head);
}

function matchesTask(task, receipt, pr, selection) {
  const { payload, result, claimed_by: actor } = task;
  const candidate = result?.ship_candidate;
  return task.id === receipt.task_id && task.status === 'in_progress' &&
    ['dev', 'codex_dev'].includes(task.task_type) && payload?.delivery_scope !== 'pr_only' &&
    [repo, 'cecelia'].includes(payload?.repo) && payload.branch === pr.branch &&
    text(actor) && selection?.actor === actor && selection.playbook === receipt.playbook &&
    selection.source_revision === receipt.source_revision &&
    candidate?.schema_version === 1 && candidate.stage === 'candidate' && candidate.task_id === task.id &&
    !(Object.hasOwn(candidate, 'dod_report_links') && Object.hasOwn(candidate, 'dod_report_link')) &&
    candidate.actor === actor && (candidate.current_run_id ?? null) === (payload.current_run_id ?? null) &&
    candidate.pr_state === 'OPEN' && candidate.merged === false && candidate.repo === repo &&
    candidate.pr_number === pr.number && candidate.pr_url === `https://github.com/${repo}/pull/${pr.number}` &&
    candidate.head_sha === pr.head && (candidate.branch ?? payload.branch) === pr.branch &&
    (candidate.base_sha === undefined || candidate.base_sha === pr.base);
}

function matchesPending(proof, receipt, selection) {
  const pending = proof.pending_criteria;
  return Array.isArray(pending) && new Set(pending).size === pending.length &&
    pending.every(key => selection.acceptance.includes(key)) &&
    (receipt.pending_criteria === undefined || (Array.isArray(receipt.pending_criteria) &&
      receipt.pending_criteria.length === pending.length &&
      pending.every(key => receipt.pending_criteria.includes(key))));
}

// 从任务重新核对独立报告，不把 Brain 的待验列表当作验收通过。
async function matchesReadback(task, selection, proof, pr, readComment) {
  const { payload, result: { ship_candidate: candidate } } = task;
  const pending = proof.pending_criteria;
  const reports = candidate.evidence.filter(item => Object.hasOwn(item, 'verifier'));
  if (task.task_type !== 'dev' || task.executor_kind !== 'headed-session' || payload.headed_manual !== 'true' ||
      payload.orchestrator !== 'headed-session' || payload.current_run_id != null || reports.length !== 1 ||
      pending.length >= selection.acceptance.length ||
      !pending.every(key => /^(?:经主线保护)?(?:发布|部署|上线)后只读(?:确认|核对|验证)\S/u.test(key))) return false;
  const [report] = reports;
  if (!(Number.isSafeInteger(report.comment_id) && report.comment_id > 0 &&
    report.verifier === proof.verifier && matchesReport(report, candidate, selection, pr) &&
    isDeepStrictEqual(report.after_merge, pending) &&
    selection.acceptance.every(key => pending.includes(key) ? !Object.hasOwn(candidate.dod_evidence, key)
      : candidate.dod_evidence[key] === report.sha256))) return false;
  const comment = await readComment(report.comment_id);
  const header = JSON.stringify({ task_id: task.id, verifier: proof.verifier, head_sha: pr.head,
    base_sha: pr.base, after_merge: pending });
  return comment?.id === report.comment_id && comment.issue_url === api + '/issues/' + pr.number &&
    ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(comment.author_association) &&
    typeof comment.body === 'string' && comment.body.startsWith(report.result + '\n' + header + '\n') &&
    createHash('sha256').update(comment.body).digest('hex') === report.sha256;
}

async function verifiedEvidence(task, receipt, pr, selection, query, readBrain, readComment) {
  const candidate = task.result.ship_candidate;
  const initial = receipt.independent;
  if (initial !== undefined && (!initial || !matchesPending(initial, receipt, selection))) return false;
  const reports = Array.isArray(candidate.evidence) ? candidate.evidence : [];
  const hasReport = verifier => reports.some(report => (!verifier || report?.verifier === verifier) &&
    matchesReport(report, candidate, selection, pr));
  if (initial?.head_sha !== undefined || initial?.verifier !== undefined) {
    return initial.head_sha === pr.head && initial.base === pr.base && text(initial.verifier) &&
      (initial.pending_criteria.length ? matchesReadback(task, selection, initial, pr, readComment) : hasReport(initial.verifier));
  }
  if (!initial && hasReport()) return true;

  // Legacy managed QA is authoritative only through Brain's task-bound readback.
  const run = task.payload.current_run_id;
  if (task.task_type !== 'codex_dev' ||
      (run == null ? task.executor_kind !== 'headed-session' || task.payload.mode === 'headless' : !text(run))) return false;
  const params = new URLSearchParams(query);
  params.set('task_id', task.id);
  const checked = await readBrain('internal/coding-merge/candidate/independent?' + params);
  const proof = checked?.independent;
  return matchesReceipt(checked, pr) && checked.task_id === task.id &&
    checked.playbook === receipt.playbook && checked.source_revision === receipt.source_revision &&
    proof?.base === pr.base && proof.head === pr.head && matchesPending(proof, receipt, selection) &&
    matchesPending(proof, checked, selection) &&
    text(proof.qa_actor) && proof.qa_actor.trim() !== candidate.actor.trim() &&
    text(proof.qa_run_id) && proof.qa_run_id.trim() !== run?.trim() &&
    ['PASS', 'PASS+NOTES'].includes(proof.verdict) &&
    (!initial || (initial.qa_actor === proof.qa_actor && initial.qa_run_id === proof.qa_run_id &&
      initial.verdict === proof.verdict && initial.head === proof.head && initial.base === proof.base &&
      matchesPending(proof, initial, selection)));
}

export async function checkOriginalTask(env, { fetchImpl = fetch, wait = sleep, attempts = 61, publishSuccess = true, expectedProof } = {}) {
  const { PR_NUMBER, GITHUB_RUN_ID, GH_TOKEN, BRAIN_URL, CECELIA_INTERNAL_TOKEN } = env;
  requireMatch(/^[1-9]\d{0,8}$/.test(PR_NUMBER) && /^[1-9]\d*$/.test(GITHUB_RUN_ID) &&
    text(GH_TOKEN) && text(CECELIA_INTERNAL_TOKEN) && text(BRAIN_URL), '缺少原单核验参数');
  const brain = new URL(BRAIN_URL);
  requireMatch(['http:', 'https:'].includes(brain.protocol) && !brain.username && !brain.password, 'Brain 地址无效');

  async function request(url, token, body, timeout = 15000) {
    return fetchImpl(url, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async function readComment(id) {
    const response = await request(api + '/issues/comments/' + id, GH_TOKEN);
    return response.ok ? response.json() : null;
  }

  async function readPull() {
    const response = await request(api + '/pulls/' + PR_NUMBER, GH_TOKEN);
    requireMatch(response.ok, '无法读取 PR');
    const pull = await response.json();
    requireMatch(pull.number === Number(PR_NUMBER) && pull.state === 'open' &&
      pull.base?.repo?.full_name === repo && pull.head?.repo?.full_name === repo && pull.base.ref === 'main' &&
      sha(pull.base.sha) && sha(pull.head.sha) && pull.head.sha !== pull.base.sha &&
      text(pull.head.ref), '需要同仓且目标为 main 的开放 PR');
    return { number: pull.number, head: pull.head.sha, base: pull.base.sha, branch: pull.head.ref };
  }

  const pr = await readPull();
  async function status(state, description) {
    const response = await request(api + '/statuses/' + pr.head, GH_TOKEN, {
      context: 'P-Stack original task', state, description,
      target_url: `https://github.com/${repo}/actions/runs/${GITHUB_RUN_ID}`,
    });
    requireMatch(response.ok, '无法登记原单核验状态');
    if (state === 'success') {
      const saved = await response.json();
      requireMatch(Number.isSafeInteger(saved?.id) && saved.id > 0, '无法确认状态身份');
      return saved.id;
    }
  }

  const query = new URLSearchParams({ repo, pr: PR_NUMBER, head: pr.head, base: pr.base });
  const deadline = Date.now() + 30 * 60 * 1000;
  let conflictDescription;
  async function readBrain(path) {
    const remaining = deadline - Date.now();
    requireMatch(remaining > 0, '等待原单超时');
    const response = await request(new URL('/api/brain/' + path, brain), CECELIA_INTERNAL_TOKEN,
      undefined, Math.min(remaining, 15000));
    if (response.status === 409) {
      // Only fixed descriptions may be sent to GitHub. A 409 still permits retries.
      const conflict = await response.json().catch(() => null);
      conflictDescription = conflictDescriptions.get(conflict?.code);
      return null;
    }
    requireMatch(response.ok, '无法读取原单');
    return response.json();
  }

  await status('pending', '等待 P-Stack 原单和同版独立验证');
  try {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        if (Date.now() + 30000 >= deadline) break;
        await wait(30000);
      }
      conflictDescription = undefined;
      const receipt = await readBrain('internal/coding-merge/candidate?' + query);
      if (!receipt) continue;
      requireMatch(matchesReceipt(receipt, pr), '候选回执身份不一致');
      const task = await readBrain('tasks/' + receipt.task_id);
      const selection = readSelection(task?.result?.coding_pathway_selection);
      if (!selection || !matchesTask(task, receipt, pr, selection) ||
          !await verifiedEvidence(task, receipt, pr, selection, query, readBrain, readComment)) continue;
      const current = await readPull();
      requireMatch(current.head === pr.head && current.base === pr.base && current.branch === pr.branch,
        '核验期间 PR 已变化');
      const verified = { number: pr.number, head: pr.head, base: pr.base, branch: pr.branch };
      requireMatch(!expectedProof || Object.keys(verified).every(key => verified[key] === expectedProof[key]), '上传回执后 PR 已变化');
      if (!publishSuccess) return verified;
      const statusId = await status('success', 'P-Stack 原单、执行者和同版独立验证一致');
      return { ...verified, status_id: statusId };
    }
    throw Error('未取得匹配的 P-Stack 原单和独立验证');
  } catch (error) {
    await status('failure', conflictDescription ?? 'P-Stack 原单或独立验证未通过，请核对当前候选并重试');
    throw error;
  }
}

export async function failOriginalTaskProof(env, proof, { fetchImpl = fetch } = {}) {
  requireMatch(/^[1-9]\d{0,8}$/.test(env.PR_NUMBER) && /^[1-9]\d*$/.test(env.GITHUB_RUN_ID) && text(env.GH_TOKEN)
    && proof?.number === Number(env.PR_NUMBER) && sha(proof.head), '原单回执无效');
  const response = await fetchImpl(api + '/statuses/' + proof.head, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + env.GH_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ context: 'P-Stack original task', state: 'failure', description: '原单验证回执未能保存',
      target_url: `https://github.com/${repo}/actions/runs/${env.GITHUB_RUN_ID}` }) });
  requireMatch(response.ok, '无法登记失败状态');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const execute = async () => {
    if (!process.env.PSTACK_PROOF_FILE) throw Error('missing_workflow_proof_output');
    if (process.argv[2] === '--failure') {
      await failOriginalTaskProof(process.env, JSON.parse(await readFile(process.env.PSTACK_PROOF_FILE, 'utf8')));
      return;
    }
    if (![2, 3].includes(process.argv.length) || (process.argv[2] && process.argv[2] !== '--success') || !process.env.GITHUB_OUTPUT) throw Error('invalid_workflow_invocation');
    const prior = process.argv[2] === '--success' ? JSON.parse(await readFile(process.env.PSTACK_PROOF_FILE, 'utf8')) : undefined;
    const proof = await checkOriginalTask(process.env, { publishSuccess: !!prior, expectedProof: prior });
    try {
      await writeFile(process.env.PSTACK_PROOF_FILE, JSON.stringify(proof), { mode: 0o600 });
      await appendFile(process.env.GITHUB_OUTPUT, `pr=${proof.number}\nhead=${proof.head}\nbase=${proof.base}\n${proof.status_id ? `status_id=${proof.status_id}\n` : ''}`);
    } catch (error) {
      await failOriginalTaskProof(process.env, proof);
      throw error;
    }
  };
  execute().catch(() => {
    console.error('P-Stack 原单检查失败，请核对原单执行权、候选、独立验收与服务状态。');
    process.exitCode = 1;
  });
}

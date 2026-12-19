import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const CONTEXT = 'poteto/candidate';
const INDEPENDENT_CONTEXT = 'poteto/independent-e2e-v1';
const SHA = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const RETRY = /^[1-9][0-9]{0,19}$/;
const NOT_REGISTERED = ['CODING_MERGE_CANDIDATE_MISSING', 'CODING_MERGE_CANDIDATE_UNVERIFIED'];

const AUTHOR_FAILURES = new Map([
  ['author', new Map([
    ['insufficient_proposals', '独立验收用例生成缺项'],
    ['invalid_proposal', '独立验收用例格式无效'],
    ['model_unavailable', '独立验收用例生成模型不可用'],
    ['invalid_response', '独立验收用例生成响应无效'],
  ])],
  ['review', new Map([
    [undefined, '独立验收用例复核被拒绝'],
    ['model_unavailable', '独立验收用例复核模型不可用'],
    ['invalid_response', '独立验收用例复核响应无效'],
  ])],
  ['registrar', new Map([[undefined, '独立验收用例登记被拒绝']])],
]);

function authorFailureDescription(rejection, runId) {
  if (rejection?.run_id !== runId) return;
  const expectedKeys = rejection.category === undefined ? 2 : 3;
  if (Object.keys(rejection).length !== expectedKeys) return;
  return AUTHOR_FAILURES.get(rejection.stage)?.get(rejection.category);
}

function matchesCandidateProof(proof, { repo, pr, head }) {
  return proof?.verdict === 'pass' && proof.repo === repo && proof.pr === pr && proof.head === head
    && typeof proof.task_id === 'string' && UUID.test(proof.task_id)
    && typeof proof.source_revision === 'string' && SHA.test(proof.source_revision)
    && typeof proof.playbook === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(proof.playbook);
}

async function readTerminalResponse(response, runId) {
  const pending = await response.json();
  if (pending?.verdict !== 'blocked' || pending.code !== 'CODING_MERGE_INDEPENDENT_UNVERIFIED') {
    throw Error('POTETO_MERGE_QA_UNAVAILABLE');
  }
  return {
    description: authorFailureDescription(pending.author_rejection, runId),
    hasReceipt: Boolean(pending.author_rejection),
  };
}

// A verified candidate may still need F1 execution. It can bind a launch, never a successful status.
function pendingF1Task(blocked, identity) {
  if (identity.repo !== 'perfectuser21/cecelia' || blocked?.f1_required !== true) return null;
  if (blocked.verdict !== 'blocked' || blocked.code !== 'CODING_MERGE_INDEPENDENT_UNVERIFIED'
    || !matchesCandidateProof(blocked.candidate, identity) || blocked.candidate.base !== identity.base) {
    throw Error('POTETO_MERGE_ADMISSION_UNVERIFIED');
  }
  return blocked.candidate.task_id;
}

async function checkRegisteredCandidate(readCandidate, wait, identity) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await readCandidate().catch(() => null);
    const proof = await response?.json().catch(() => null);
    if (response?.status === 200) {
      if (!matchesCandidateProof(proof, identity) || proof.base !== identity.base) {
        throw Error('POTETO_MERGE_ADMISSION_UNVERIFIED');
      }
      return proof.task_id;
    }
    if (response?.status !== 409 || proof?.verdict !== 'blocked') throw Error('POTETO_MERGE_ADMISSION_UNAVAILABLE');
    const f1Task = pendingF1Task(proof, identity);
    if (f1Task) return f1Task;
    if (proof.code === 'CODING_MERGE_TASK_AMBIGUOUS') return null;
    if (!NOT_REGISTERED.includes(proof.code)) throw Error('POTETO_MERGE_ADMISSION_UNVERIFIED');
    if (attempt < 3) await wait(5000);
  }
  return null;
}

export async function checkPotetoMergeCandidate({
  repo, number, githubToken, brainToken, fetchFn = globalThis.fetch, independent = false, launchQa = false,
  wait = delay, now = Date.now, deadlineMs = 10 * 60 * 1000, retry, completedCi, expectedHead, expectedBase,
  requireRegisteredCandidate = false, reportProgress = () => {},
}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '')
    || !githubToken || !brainToken
    || (expectedHead !== undefined && !SHA.test(expectedHead))
    || (expectedBase !== undefined && (typeof expectedBase !== 'string' || !SHA.test(expectedBase)))
    || typeof requireRegisteredCandidate !== 'boolean'
    || (requireRegisteredCandidate && (typeof expectedHead !== 'string' || expectedBase === undefined))
    || (completedCi
      ? !SHA.test(completedCi.head ?? '') || typeof completedCi.branch !== 'string'
        || !completedCi.branch || completedCi.branch.length > 255
      : !/^[1-9][0-9]{0,8}$/.test(String(number ?? '')))
    || (retry !== undefined && (!independent || !launchQa || typeof retry !== 'string' || !RETRY.test(retry)))) {
    throw Error('POTETO_MERGE_CONFIG_INVALID');
  }
  const toonflow = repo === 'perfectuser21/zenithjoy-toonflow';
  const recoverMissingCases = repo === 'perfectuser21/cecelia' && independent && launchQa;
  const baseBranch = toonflow ? 'master' : 'main';
  const pulls = `https://api.github.com/repos/${repo}/pulls`;
  async function github(target, data) {
    const response = await fetchFn(target, {
      method: data ? 'POST' : 'GET',
      redirect: 'error',
      headers: { authorization: `Bearer ${githubToken}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
      ...(data ? { body: JSON.stringify(data) } : {}),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error('POTETO_MERGE_GITHUB_UNAVAILABLE');
    if (data) {
      await response.body?.cancel();
      return null;
    }
    return response.json();
  }
  let prNumber = Number(number);
  if (completedCi) {
    // GitHub can omit workflow_run.pull_requests, including for same-repo runs.
    const search = new URL(pulls);
    search.search = new URLSearchParams({ state: 'open', base: baseBranch,
      head: `${repo.split('/')[0]}:${completedCi.branch}`, per_page: '2' });
    const matches = await github(search.href);
    if (!Array.isArray(matches) || matches.length !== 1) return null;
    const [match] = matches;
    if (match?.head?.sha !== completedCi.head || match.head?.ref !== completedCi.branch
      || match.head?.repo?.full_name !== repo || match.base?.ref !== baseBranch || match.base?.repo?.full_name !== repo
      || !Number.isSafeInteger(match.number) || match.number <= 0) return null;
    prNumber = match.number;
  }
  const url = `${pulls}/${prNumber}`;
  const pr = await github(url);
  if (expectedHead && pr?.head?.sha !== expectedHead) return null;
  if (expectedBase && pr?.base?.sha !== expectedBase) return null;
  if (completedCi && (pr?.state !== 'open' || pr.draft !== false
    || pr.head?.sha !== completedCi.head || pr.head.ref !== completedCi.branch)) return null;
  if (pr?.number !== prNumber || pr.state !== 'open' || pr.draft !== false || pr.base?.ref !== baseBranch
    || pr.base?.repo?.full_name !== repo || pr.head?.repo?.full_name !== repo || !SHA.test(pr.head?.sha ?? '')
    || !SHA.test(pr.base.sha ?? '')) {
    throw Error('POTETO_MERGE_PR_INVALID');
  }
  const head = pr.head.sha;
  const base = pr.base.sha;
  const identity = { repo, pr: prNumber, head, base };
  const deadline = now() + deadlineMs;
  const waitForQa = async ms => {
    if (now() + ms > deadline) throw Error('POTETO_MERGE_QA_DEADLINE_EXCEEDED');
    await wait(ms);
    if (now() >= deadline) throw Error('POTETO_MERGE_QA_DEADLINE_EXCEEDED');
  };
  const context = independent ? INDEPENDENT_CONTEXT : CONTEXT;
  const statusUrl = `https://api.github.com/repos/${repo}/statuses/${head}`;
  const status = (state, description) => github(statusUrl, { context, state, description });
  const brain = new URL('http://100.79.41.61:5221/api/brain/internal/coding-merge/candidate');
  let admittedTask;
  const requestBrain = (path = '', method = 'GET', readIndependent = independent, failedRun) => {
    const endpoint = new URL(brain);
    if (readIndependent) endpoint.pathname += '/independent';
    endpoint.pathname += path;
    endpoint.search = new URLSearchParams({
      repo, pr: String(prNumber), head, base,
    }).toString();
    if (admittedTask && readIndependent) endpoint.searchParams.set('task_id', admittedTask);
    if (failedRun) endpoint.searchParams.set('failed_qa_run_id', failedRun);
    if (retry && (path === '/start' || path === '/inspect')) endpoint.searchParams.set('retry', retry);
    return fetchFn(endpoint.href, {
      method, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(failedRun ? Math.max(1, Math.min(18000, deadline - now())) : 18000), headers: { 'X-Internal-Token': brainToken },
    });
  };
  if (requireRegisteredCandidate) {
    admittedTask = await checkRegisteredCandidate(() => requestBrain('', 'GET', false), waitForQa, identity);
    if (!admittedTask) return null;
  }
  await status('pending', '核验原任务与当前候选提交');
  let verdict, qaFailure, terminalDescription, requiresBase = independent;
  try {
    let response = await requestBrain();
    const f1Missing = response.status === 409 && !independent
      && pendingF1Task(await response.clone().json().catch(() => null), identity);
    if (f1Missing) {
      if (admittedTask && admittedTask !== f1Missing) throw Error('POTETO_MERGE_ADMISSION_UNVERIFIED');
      admittedTask = f1Missing;
    }
    let expectedQaRun, failedQaRun;
    if (independent && launchQa) {
      for (let attempt = 0; response.status === 409 && attempt < 20; attempt += 1) {
        const blocked = await response.json().catch(() => null);
        if (recoverMissingCases && blocked?.verdict !== 'blocked') throw Error('POTETO_MERGE_QA_UNAVAILABLE');
        if (blocked?.code === 'CODING_MERGE_INDEPENDENT_UNVERIFIED') break;
        if (!NOT_REGISTERED.includes(blocked?.code) || attempt === 19) throw Error('POTETO_MERGE_QA_UNAVAILABLE');
        await waitForQa(15000);
        response = await requestBrain();
      }
    }
    if (response.status === 409 && ((independent && launchQa) || f1Missing)) {
      if (recoverMissingCases && !admittedTask) {
        admittedTask = await checkRegisteredCandidate(() => requestBrain('', 'GET', false), waitForQa, identity);
        if (!admittedTask) throw Error('POTETO_MERGE_ADMISSION_UNVERIFIED');
        if (now() >= deadline) throw Error('POTETO_MERGE_QA_DEADLINE_EXCEEDED');
      }
      const start = await requestBrain('/start', 'POST', true);
      if (start.status !== 202) throw Error('POTETO_MERGE_QA_UNAVAILABLE');
      const started = await start.json();
      if (typeof started.run_id !== 'string' || !UUID.test(started.run_id) || !['accepted', 'already_accepted'].includes(started.status)) {
        throw Error('POTETO_MERGE_QA_UNAVAILABLE');
      }
      expectedQaRun = started.run_id;
      let exited = false;
      for (let attempt = 0; attempt < 40; attempt++) {
        // 最后一次只读核验留出网络时间。总预算到期后不接受任何回执。
        const remaining = deadline - now();
        const finalRead = failedQaRun && remaining <= 20000;
        await waitForQa(finalRead ? Math.min(15000, Math.max(0, remaining - 5000)) : 15000);
        if (failedQaRun) {
          // Brain schedules the replacement run. Only read the pinned candidate.
          response = await requestBrain('', 'GET', true, failedQaRun);
          if (now() >= deadline) throw Error('POTETO_MERGE_QA_DEADLINE_EXCEEDED');
          if (response.status === 200) {
            qaFailure = undefined;
            exited = true;
            break;
          }
          if (response.status !== 409) throw Error('POTETO_MERGE_QA_UNAVAILABLE');
          const { description, hasReceipt } = await readTerminalResponse(response, failedQaRun);
          if (attempt % 4 === 0 || hasReceipt || finalRead) {
            reportProgress({ phase:'case-author', attempt, hasReceipt, matched:Boolean(description) });
          }
          if (description) {
            terminalDescription = description;
            qaFailure = undefined;
            exited = true;
            break;
          }
          if (finalRead) {
            qaFailure = hasReceipt
              ? '独立验收未取得与当前运行匹配的终止回执'
              : '独立验收补件未返回终止回执或有效签名';
            throw Error('POTETO_MERGE_QA_UNAVAILABLE');
          }
          continue;
        }
        const read = await requestBrain('/inspect', 'GET', true);
        if (!read.ok) throw Error('POTETO_MERGE_QA_UNAVAILABLE');
        const observed = await read.json();
        if (observed.run_id !== started.run_id || !['reserved', 'submitted', 'running', 'exited'].includes(observed.status)) {
          throw Error('POTETO_MERGE_QA_UNAVAILABLE');
        }
        // 执行器和补件账本独立更新。只允许此旁路提前报告拒绝，成功仍由正常验签路径判定。
        if (recoverMissingCases && observed.status !== 'exited' && attempt % 4 === 1 && now() < deadline) {
          const check = await requestBrain('', 'GET', true, started.run_id).catch(() => null);
          const terminal = check?.status === 409
            ? await readTerminalResponse(check, started.run_id).catch(() => null) : null;
          if (check && !check.bodyUsed) await check.body?.cancel();
          reportProgress({ phase:observed.status, attempt, http:check?.status ?? 0,
            hasReceipt:Boolean(terminal?.hasReceipt), matched:Boolean(terminal?.description) });
          if (now() >= deadline) throw Error('POTETO_MERGE_QA_DEADLINE_EXCEEDED');
          if (terminal?.description) {
            response = check;
            terminalDescription = terminal.description;
            exited = true;
            break;
          }
        }
        if (observed.status === 'exited') {
          if (observed.exit_code === 78 && recoverMissingCases) {
            failedQaRun = started.run_id;
            expectedQaRun = undefined;
            qaFailure = '独立验收缺少当前提交的用例';
            continue;
          }
          if (observed.exit_code !== 0) {
            if (observed.exit_code === 78) qaFailure = '独立验收缺少当前提交的用例';
            else qaFailure = Number.isInteger(observed.exit_code)
              ? `独立验收执行失败（退出码 ${observed.exit_code}）` : '独立验收退出，未返回退出码';
            throw Error('POTETO_MERGE_QA_FAILED');
          }
          response = await requestBrain();
          exited = true;
          break;
        }
      }
      if (!exited) throw Error('POTETO_MERGE_QA_UNAVAILABLE');
    }
    if (response.status === 409) {
      if (!response.bodyUsed) await response.body?.cancel();
      verdict = 'blocked';
    } else if (response.ok) {
      const proof = await response.json();
      requiresBase = independent || Boolean(f1Missing) || proof?.f1_required === true;
      const qa = proof?.independent;
      verdict = matchesCandidateProof(proof, identity)
        && (!toonflow || independent || proof.base === base)
        && (!admittedTask || (proof.task_id === admittedTask && (independent || proof.base === base)))
        && (!requiresBase || (qa?.base === base && qa.head === head && typeof qa.qa_run_id === 'string' && UUID.test(qa.qa_run_id)
          && qa.qa_run_id !== failedQaRun
          && (!expectedQaRun || qa.qa_run_id === expectedQaRun)
          && ['PASS', 'PASS+NOTES'].includes(qa.verdict))) ? 'pass' : 'unverified';
    }
    if (verdict === 'pass' || terminalDescription) {
      const confirmed = await github(url);
      if ((failedQaRun || f1Missing) && now() >= deadline) throw Error('POTETO_MERGE_QA_DEADLINE_EXCEEDED');
      if (confirmed?.head?.sha !== head || confirmed.state !== 'open' || confirmed.number !== prNumber
        || confirmed.base?.ref !== baseBranch || confirmed.base.repo?.full_name !== repo
        || confirmed.head.repo?.full_name !== repo || ((requiresBase || expectedBase || toonflow) && confirmed.base.sha !== base)
        || ((completedCi || requireRegisteredCandidate || toonflow) && confirmed.draft !== false)) verdict = 'superseded';
      else if (terminalDescription) qaFailure = terminalDescription;
    }
  } catch (error) {
    verdict = error.message === 'POTETO_MERGE_QA_DEADLINE_EXCEEDED' ? 'deadline' : 'unverified';
  }
  if (verdict !== 'pass') {
    await status(verdict === 'blocked' || verdict === 'superseded' ? 'failure' : 'error',
      verdict === 'superseded' ? 'PR 提交已变化'
        : verdict === 'deadline' ? '独立验收等待超出总预算' : qaFailure ?? '原单或验收凭证未通过');
    throw Error(qaFailure ? 'POTETO_MERGE_QA_FAILED' : 'POTETO_MERGE_CANDIDATE_UNVERIFIED');
  }
  await status('success', '已核对原单、Poteto 方法、验收证据与当前提交');
  return { repo, pr: prNumber, head, ...(independent ? { base } : {}), context };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const independent = process.env.POTETO_INDEPENDENT_SHADOW === '1';
    const checked = await checkPotetoMergeCandidate({
      repo: process.env.GITHUB_REPOSITORY,
      number: process.env.POTETO_PR_NUMBER,
      githubToken: process.env.GH_TOKEN,
      brainToken: process.env.CECELIA_INTERNAL_TOKEN,
      independent,
      launchQa: independent,
      reportProgress: event => process.stderr.write(JSON.stringify({ qa_progress:event }) + '\n'),
      expectedHead: process.env.POTETO_EXPECTED_HEAD,
      expectedBase: process.env.POTETO_EXPECTED_BASE,
      requireRegisteredCandidate: process.env.POTETO_REQUIRE_REGISTERED_CANDIDATE === '1',
      completedCi: process.env.GITHUB_EVENT_NAME === 'workflow_run'
        ? { head: process.env.POTETO_CI_HEAD, branch: process.env.POTETO_CI_BRANCH } : undefined,
      retry: independent && process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' ? process.env.GITHUB_RUN_ID ?? '' : undefined,
    });
    console.log(JSON.stringify(checked ?? { outcome: 'no_current_candidate' }));
  } catch (error) {
    console.error(/^POTETO_MERGE_[A-Z_]+$/.test(error.message) ? error.message : 'POTETO_MERGE_FAILED');
    process.exitCode = 1;
  }
}

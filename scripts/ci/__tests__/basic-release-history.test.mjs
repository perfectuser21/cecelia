import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {releaseResult} from '../deploy-evidence.mjs';

test('4d1f7145 主线 44 次尝试按作业和日志回放，旧预检不补推细分', () => {
  const rows = readFileSync(new URL('./fixtures/release-4d1f7145.csv', import.meta.url), 'utf8').trim().split('\n').slice(1);
  const missingLogs = [];
  const attempts = new Set(), commits = new Set(), totals = {}, reasons = {};
  const capacity = {'Mac容量':'mac_capacity', '美国容量':'us_capacity', '归档':'archive'};
  for (const row of rows) {
    const [run, attempt, sha, job, log, reason, blocker, http] = row.split(',');
    assert.match(sha, /^[a-f0-9]{40}$/);
    assert.match(run + '/' + attempt, /^\d+\/\d+$/);
    attempts.add(run + '/' + attempt);
    commits.add(sha);
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    let result = 'ci';
    if (reason !== '未进入') {
      assert.match(job, /^\d+$/);
      if (!log) missingLogs.push(job);
      else assert.match(log, /^cecelia-deploy-[0-9TZ-]+\.log$/);
      const stages = {};
      if (http) stages.director = 'failed';
      if (blocker === '通过') stages.director = 'passed';
      if (capacity[blocker]) stages[blocker === 'Mac容量' ? 'snapshot' : 'us_import'] = capacity[blocker];
      result = releaseResult({stages, director:{attempts:[{http:Number(http)}]}});
    } else assert.equal(blocker, 'CI');
    totals[result] = (totals[result] ?? 0) + 1;
  }
  assert.deepEqual(missingLogs, ['159786688394','159588857810','159363474490']);
  assert.equal(attempts.size, 44);
  assert.equal(commits.size, 30);
  assert.deepEqual(reasons, {native_unsettled:29, certification_expired:11, 未进入:4});
  assert.deepEqual(totals, {ci:4, mac_capacity:12, us_capacity:12, archive:2, director_503:5, passed:9});
});

test('缺证不能把 Brain 结算认作整次成功，503 后恢复按最终核验', () => {
  assert.equal(releaseResult({settlement:'passed'}), 'incomplete');
  assert.equal(releaseResult({settlement:'failed'}), 'unknown_failure');
  assert.equal(releaseResult({stages:{director:'passed'}, director:{attempts:[{http:503},{http:200}]}}), 'passed');
});

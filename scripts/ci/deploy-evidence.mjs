import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function releaseResult({stages = {}, settlement, director, action}) {
  if (action === 'rejected') return 'rejected';
  if (stages.director === 'failed') return director?.attempts?.at(-1)?.http === 503 ? 'director_503' : 'director_failed';
  for (const phase of ['queue','build','us_import','snapshot','switch']) {
    const value = stages[phase];
    if (['us_capacity','mac_capacity','candidate_capacity','archive'].includes(value)) return value;
    if (value === 'failed') return phase + '_failed';
  }
  if (settlement === 'timeout' || settlement === 'rejected') return settlement;
  if (settlement === 'failed') return 'unknown_failure';
  return stages.director === 'passed' ? 'passed' : 'incomplete';
}

export function record(path, target, update) {
  if (!path) return;
  try {
    const report = JSON.parse(readFileSync(path, 'utf8'));
    if (report.schema !== 'brain-deploy-preflight/v1' || report.target_sha !== target) return;
    update(report);
    report.result = releaseResult(report);
    writeFileSync(path + '.next', JSON.stringify(report, null, 2) + '\n');
    renameSync(path + '.next', path);
  } catch { process.stderr.write('发布阶段证据未能追加\n'); }
}

const image = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const outcomes = new Set(['running','passed','failed','skipped','mac_capacity','candidate_capacity','us_capacity','archive']);
function collect(report, event, code, log, polls) {
  const stages = report.stages ??= {build:'unknown', us_import:'unknown', snapshot:'unknown', switch:'unknown', director:'not_started'};
  if (event === 'trigger') {
    const queue = report.queue ??= [];
    const result = code === '202' ? 'accepted' : code === '409' ? 'busy' : 'failed';
    queue.push({result, http:code, log:log || null, at:new Date().toISOString()});
    stages.queue = result;
    return;
  }
  report.polls = Number(polls);
  report.settlement = code;
  let status;
  try { status = JSON.parse(readFileSync(0, 'utf8')); } catch { return; }
  if (!status) return;
  const evidence = status.release;
  if (log && evidence?.log === log && evidence.target_sha === report.target_sha) {
    for (const phase of ['build','us_import','snapshot']) {
      const value = evidence.stages?.[phase];
      if (outcomes.has(value)) stages[phase] = value;
    }
    if (['running','skipped'].includes(evidence.stages?.switch)) stages.switch = evidence.stages.switch;
    if (typeof evidence.deployment_id === 'string' && /^[a-f0-9-]{36}$/.test(evidence.deployment_id)) {
      report.deployment_id = evidence.deployment_id;
    }
    if (image(evidence.candidate_image_id)) report.candidate_image_id = evidence.candidate_image_id;
  }
  if (code === 'passed' && status.git_sha === report.target_sha && image(status.settlement?.image_id)) {
    report.actual_image_id = status.settlement.image_id;
    report.settled_runtime_sha = status.git_sha;
    if (stages.switch === 'running') {
      stages.switch = report.deployment_id && report.deployment_id === status.settlement.deployment_id
        && report.candidate_image_id === report.actual_image_id ? 'passed' : 'unknown';
    }
  } else if (stages.switch === 'running') {
    const sameLog = typeof status.log_path === 'string' && status.log_path.split('/').at(-1) === log;
    stages.switch = code === 'failed' && sameLog ? 'failed' : 'unknown';
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [path,target,...args] = process.argv.slice(2);
  record(path, target, report => collect(report, ...args));
}

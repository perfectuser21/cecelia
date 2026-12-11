import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BRAIN_FIXTURE_FAILURE_REASONS, createPotetoQaProbe, readCaseAuthorQaManifest } from './poteto-qa-probe.mjs';
import { digest, proposedCase } from './poteto-qa-registrar.mjs';

const unavailableReasons = new Set([
  'container_create_failed', 'revision_sync_failed', 'revision_unavailable', 'runtime_oom',
  'cleanup_unconfirmed', 'credential_unavailable', 'exit_unconfirmed', 'fixture_execution_unconfirmed',
  'sandbox_start_unconfirmed', 'sandbox_archive_unconfirmed', 'sandbox_dependency_image_invalid',
  'sandbox_source_layout_invalid', 'sandbox_dependency_link_failed', 'sandbox_fixture_stage_failed',
  ...BRAIN_FIXTURE_FAILURE_REASONS,
]);

export function readReplayDiagnostic(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === 'criterion_index,reason,revision'
    && ['base','head'].includes(value.revision) && unavailableReasons.has(value.reason)
    && (value.criterion_index === null || (Number.isSafeInteger(value.criterion_index)
      && value.criterion_index >= 0 && value.criterion_index < 64)) ? value : null;
}

function unavailableReason(error) {
  const prefix = 'poteto_qa_probe_';
  const message = error?.message;
  const reason = typeof message === 'string' && message.startsWith(prefix) ? message.slice(prefix.length) : null;
  return unavailableReasons.has(reason) ? reason : null;
}

// The registrar launches this fixed entry point as the existing unprivileged QA service account.
export async function replayReviewedCases(binding, {readManifest = readCaseAuthorQaManifest, probeFactory = createPotetoQaProbe, brainImage}={}) {
  const manifest=readManifest(binding.repo);
  if (manifest?.repo!==binding.repo) throw Error('qa_registrar_repo_missing');
  const entries=binding.proposals.map(p=>proposedCase(binding,p,brainImage));
  const byCriterion=new Map(entries.map(e=>[e.registration.criterion,e]));
  const probe=probeFactory({manifest,loadRegistration:key=>{
    const e=byCriterion.get(key.criterion);
    if (!e || key.repo!==binding.repo || key.task_id!==binding.task_id || key.candidate_revision!==binding.head) {
      throw Error('poteto_qa_case_unknown');
    }
    return e;
  }});
  const criteria=entries.map(e=>({criterion:e.registration.criterion}));
  const stdin=JSON.stringify({task_id:binding.task_id,criteria});
  const input={task_id:binding.task_id,qa_run_id:binding.author_run_id,repo:binding.repo,candidate_revision:binding.head,
    stdin,stdin_sha256:digest(stdin),criteria};
  const check=async side=>{
    const revision=binding[side];
    let result;
    try { result=await probe({...input,revision}); }
    catch (error) {
      const reason=unavailableReason(error);
      if (!reason) throw error;
      const unavailable=Error('qa_registrar_replay_unavailable');
      const index=error.criterionIndex;
      unavailable.diagnostic=readReplayDiagnostic({ revision:side, reason,
        criterion_index:Number.isSafeInteger(index) && index>=0 && index<criteria.length && index<64 ? index : null });
      throw unavailable;
    }
    if (result.revision!==revision || result.repo!==binding.repo || result.candidate_revision!==binding.head
      || result.qa_run_id!==binding.author_run_id || result.observations.length!==entries.length) throw Error('qa_registrar_observation_invalid');
    return result.observations.map((observation,i)=>{
      const item=entries[i], bytes=JSON.parse(observation.bytes.toString('utf8'));
      if (observation.criterion!==item.registration.criterion || observation.case_pin?.value!==item.registration.case_pin.value
        || bytes.revision!==revision || bytes.fixture_sha256!==item.case.fixture_sha256 || bytes.case_id!==item.case.id
        || bytes.task_input_sha256!==input.stdin_sha256) throw Error('qa_registrar_observation_invalid');
      return bytes.exit_code;
    });
  };
  const base=await check('base');
  const head=await check('head');
  return entries.map((entry,i)=>({criterion:entry.registration.criterion,fixture_sha256:entry.case.fixture_sha256,
    base_revision:binding.base,head_revision:binding.head,base_exit:base[i],head_exit:head[i],
    ...(entry.case.runtime && { case_pin: entry.registration.case_pin.value })}));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  if (!process.getuid?.() || process.argv.length!==2) throw Error('qa_registrar_replay_identity_invalid');
  process.chdir(dirname(process.argv[1]));
  const chunks=[]; let size=0;
  for await(const chunk of process.stdin) {
    size+=chunk.length;
    if (size>320000) throw Error('qa_registrar_too_large');
    chunks.push(chunk);
  }
  try {
    const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const result=Object.hasOwn(input,'binding')
      ? await replayReviewedCases(input.binding, { brainImage: input.brainImage })
      : await replayReviewedCases(input);
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    const diagnostic=readReplayDiagnostic(error?.diagnostic);
    if (diagnostic) process.stdout.write(JSON.stringify(diagnostic));
    process.exitCode=diagnostic || unavailableReason(error) ? 75 : 65;
  }
}

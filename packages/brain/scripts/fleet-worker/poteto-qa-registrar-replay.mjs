import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPotetoQaProbe, readCaseAuthorQaManifest } from './poteto-qa-probe.mjs';
import { digest, proposedCase } from './poteto-qa-registrar.mjs';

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
  const check=async revision=>{
    const result=await probe({...input,revision});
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
  const base=await check(binding.base);
  const head=await check(binding.head);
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
    const unavailable=['poteto_qa_probe_container_create_failed','poteto_qa_probe_revision_sync_failed',
      'poteto_qa_probe_runtime_oom','poteto_qa_probe_cleanup_unconfirmed','poteto_qa_probe_credential_unavailable'];
    process.exitCode=unavailable.includes(error.message) ? 75 : 65;
  }
}

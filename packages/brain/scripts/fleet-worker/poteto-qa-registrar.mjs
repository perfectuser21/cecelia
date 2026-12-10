import { createHash, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { posix } from 'node:path';
import { casePin, markdownHeadingFixture } from './poteto-qa-cases.mjs';
import authority from './qa-author-contract.cjs';

export const reviewSchema = 'poteto-qa-case-review/v1';
export const digest = value => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{40}$/;
const text = (value, max) => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= max && !value.includes('\0');
const fields = (value, names) => value && Object.keys(value).sort().join(',') === names.split(',').sort().join(',');
const requireFact = (condition, code) => { if (!condition) throw new Error('qa_registrar_' + code); };

export function compileAssertion(assertion) {
  const kind = assertion?.kind;
  if (kind === 'node_behavior') {
    requireFact(fields(assertion,'kind,source') && text(assertion.source,24000),'assertion_invalid');
    // This is a fixture delivered only to the existing unprivileged, offline probe container.
    return Buffer.from(assertion.source);
  }
  const locator = assertion?.path;
  requireFact(text(locator,512) && !posix.isAbsolute(locator) && locator === posix.normalize(locator)
    && !locator.split('/').some(part => !part || part === '.' || part === '..' || part === '.git')
    && !locator.includes('\\') && !/[\x00-\x1f]/.test(locator),'assertion_invalid');
  let expression;
  if (kind === 'markdown_heading') {
    requireFact(fields(assertion,'kind,path,level,text') && Number.isInteger(assertion.level)
      && assertion.level >= 1 && assertion.level <= 6 && text(assertion.text,400)
      && !/[\r\n]/.test(assertion.text),'assertion_invalid');
    const parents = locator.split('/').slice(0,-1);
    const checkParents = "let dir=process.cwd(); for (const segment of "+JSON.stringify(parents)+") {"
      + "dir=require('node:path').join(dir,segment); const info=require('node:fs').lstatSync(dir,{throwIfNoEntry:false});"
      + "if(info && !info.isDirectory())process.exit(125); }\n";
    return Buffer.from(checkParents + markdownHeadingFixture({file:locator,title:assertion.text,level:assertion.level}));
  } else {
    requireFact(kind === 'json_scalar' && fields(assertion,'kind,path,pointer,equals')
      && Array.isArray(assertion.pointer) && assertion.pointer.length <= 24
      && assertion.pointer.every(key=>text(key,120) && !['__proto__','prototype','constructor'].includes(key))
      && (assertion.equals === null || ['boolean','number'].includes(typeof assertion.equals) || text(assertion.equals,1024)), 'assertion_invalid');
    expression = "let value=JSON.parse(body); for (const key of "+JSON.stringify(assertion.pointer)
      +") { require('node:assert/strict').ok(value && Object.hasOwn(value,key)); value=value[key]; } require('node:assert/strict').deepEqual(value,"+JSON.stringify(assertion.equals)+");";
  }
  return Buffer.from("const fs=require('node:fs');const path=require('node:path');const target=fs.realpathSync("+JSON.stringify(locator)
    +");if(!target.startsWith(process.cwd()+path.sep)||fs.statSync(target).size>1048576)throw Error('fixture_path');const body=fs.readFileSync(target,'utf8');"+expression+"\n");
}

export function readReviewedEnvelope(envelope, key) {
  requireFact(fields(envelope,'body,signature') && text(envelope.body,320000) && /^[A-Za-z0-9_-]+$/.test(envelope.body)
    && /^[A-Za-z0-9_-]{86}$/.test(envelope.signature ?? '') && key?.asymmetricKeyType==='ed25519','review_invalid');
  const bytes=Buffer.from(envelope.body,'base64url');
  requireFact(bytes.toString('base64url')===envelope.body && verify(null,bytes,key,Buffer.from(envelope.signature,'base64url')),'review_invalid');
  const r=JSON.parse(bytes.toString('utf8'));
  requireFact(fields(r,'schema_version,task_id,author_task_id,repo,pr,base,head,development_run_id,failed_qa_run_id,criteria_sha256,criteria,author_run_id,author_thread_id,review_thread_id,proposals') && r.schema_version===reviewSchema
    && [r.task_id,r.author_task_id,r.development_run_id,r.failed_qa_run_id,r.author_run_id,r.author_thread_id,r.review_thread_id].every(value=>uuid.test(value ?? ''))
    && new Set([r.task_id,r.author_task_id,r.development_run_id,r.failed_qa_run_id,r.author_run_id,r.author_thread_id,r.review_thread_id]).size===7
    && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(r.repo)
    && Number.isSafeInteger(r.pr) && r.pr>0 && sha.test(r.base ?? '') && sha.test(r.head ?? '') && r.base!==r.head
    && authority.criteriaDigest(r.criteria)===r.criteria_sha256 && /^[a-f0-9]{64}$/.test(r.criteria_sha256 ?? '')
    && Array.isArray(r.proposals) && r.proposals.length>0 && r.proposals.length<=r.criteria.length
    && new Set(r.proposals.map(p=>p.criterion)).size===r.proposals.length,'binding_invalid');
  for (const p of r.proposals) {
    requireFact(fields(p,'criterion,assertion') && r.criteria.includes(p.criterion),'criterion_invalid');
    compileAssertion(p.assertion);
  }
  return r;
}

export async function assertLiveReview(ledger,r) {
  const [parent,child,pr]=await Promise.all([ledger.readTask(r.task_id),ledger.readTask(r.author_task_id),ledger.readPullRequest(r.repo,r.pr)]);
  const { schema_version,author_run_id,author_thread_id,review_thread_id,proposals,...binding }=r;
  requireFact(isDeepStrictEqual(authority.authorBinding(parent),binding) && authority.matchesChild(child,binding)
    && child.status==='in_progress' && authority.authorRunId(parent,binding,child.result?.qa_author_retry?.attempt ?? 0)===author_run_id
    && pr?.repo===r.repo && pr.pr===r.pr
    && pr.base===r.base && pr.head===r.head && pr.state==='OPEN' && pr.merged===false
    && pr.base_ref===parent.payload.base_ref,'authority_changed');
}

export function proposedCase(r,p) {
  const bytes=compileAssertion(p.assertion);
  const item={id:'reviewed-'+digest(p.criterion).slice(0,24),argv:['node','/poteto-qa-case'],fixtureBytes:bytes,fixture_sha256:digest(bytes)};
  return {case:item,registration:{repo:r.repo,task_id:r.task_id,criterion:p.criterion,candidate_revision:r.head,
    case_id:item.id,case_pin:{kind:'sha256',value:casePin(item)}}};
}

export async function registerReviewedCases({envelope,key,ledger,replay,save}) {
  const r=readReviewedEnvelope(envelope,key);
  await assertLiveReview(ledger,r);
  const entries=r.proposals.map(p=>proposedCase(r,p));
  // Check every proposal before authorizing the first persistent registration.
  const results=await replay(r,entries);
  requireFact(Array.isArray(results) && results.length===entries.length && entries.every(({registration,case:item},i)=>{
    const pair=results[i];
    return pair?.criterion===registration.criterion && pair.fixture_sha256===item.fixture_sha256
      && pair.base_revision===r.base && pair.head_revision===r.head && pair.base_exit===1 && pair.head_exit===0;
  }),'replay_failed');
  const registrations=[];
  for(const entry of entries) {
    await assertLiveReview(ledger,r);
    const saved=await save(entry);
    requireFact(isDeepStrictEqual(saved.registration,entry.registration),'registration_unconfirmed');
    registrations.push({criterion:saved.registration.criterion,case_id:saved.registration.case_id,case_pin:saved.registration.case_pin});
  }
  return {status:'registered',author_task_id:r.author_task_id,head:r.head,criteria_sha256:r.criteria_sha256,registrations};
}

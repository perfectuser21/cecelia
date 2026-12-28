import {createHash, randomUUID} from 'node:crypto';
import {parse} from 'acorn';
import {load as yaml} from '../lib/yaml-compat.js';
import {digest} from '../orchestrator/commander-decision.js';
import {createFixedGitReadSession,readCentralSkillFile} from './fixed-git-source.js';

const repo='perfectuser21/zenithjoy-skills';
const skill='workflow-verification',namespace='shared_verification',key='verification';
const sourcePath=skill+'/scripts/local.mjs',entry=sourcePath+'#runActivity';
const paths=[sourcePath,skill+'/scripts/originals.mjs','activity-authoring/scripts/definition.mjs','activity-authoring/scripts/activity.mjs'];
const sha=value=>typeof value==='string'&&/^[0-9a-f]{40}$/.test(value);
const semver=value=>typeof value==='string'&&/^\d+\.\d+\.\d+$/.test(value);
const url=revision=>'https://github.com/'+repo+'/blob/'+revision+'/'+sourcePath;
const fail=(code,status=409)=>{throw Object.assign(Error(code),{code,status});};

// 提交号按 160 位整数重新编码，路径段只来自定长小写十六进制输出。
function commitHex(value){
  return BigInt('0x'+value).toString(16).padStart(40,'0');
}

async function trustedSource(requested,{fetchFn=globalThis.fetch,resolveToken=async()=>(await import('../github-credentials.js')).resolveGitHubToken()}={}){
  const token=await resolveToken(),signal=AbortSignal.timeout(60000);
  async function get(path){
    const response=await fetchFn('https://api.github.com/repos/'+repo+'/'+path,{
      redirect:'error',signal,headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token}
    });
    if(!response.ok)fail('verification_source_unavailable',503);
    return response.json();
  }
  const main=await get('branches/main'),head=main?.commit?.sha;
  if(main?.name!=='main'||main.protected!==true||!sha(head))fail('verification_main_invalid',422);
  // 读取文件只使用 GitHub 返回的主线提交或经比对确认的祖先。
  let revision=head;
  if(head!==requested){
    const comparison=await get('compare/'+commitHex(requested)+'...'+commitHex(head)+'?per_page=1');
    if(comparison?.status!=='ahead'||comparison.base_commit?.sha!==requested||comparison.merge_base_commit?.sha!==requested)
      fail('verification_revision_unmerged',422);
    revision=comparison.base_commit.sha;
  }
  const options={fetchFn,resolveToken:async()=>token,signal,gitSession:createFixedGitReadSession()};
  const read=path=>readCentralSkillFile(path,revision,options);
  const header=(await read(skill+'/SKILL.md')).toString().match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const spec=header&&yaml(header[1]),version=spec?.metadata?.version;
  if(spec?.name!==skill||!semver(version))fail('verification_skill_invalid',422);
  const files={};
  for(const path of paths){
    const bytes=await read(path);
    files[path]=createHash('sha256').update(bytes).digest('hex');
    if(path===sourcePath){
      // 仅解析导出声明，Brain 不执行下载的代码。
      const declarations=parse(bytes.toString(),{ecmaVersion:'latest',sourceType:'module'}).body
        .filter(n=>n.type==='ExportNamedDeclaration'&&n.declaration).map(n=>n.declaration);
      if(!declarations.some(d=>d.kind==='const'&&d.declarations.some(v=>v.id.name==='verificationVersion'&&v.init?.value===version))
        ||!['definition','runActivity'].every(name=>declarations.some(d=>d.type==='FunctionDeclaration'&&d.id.name===name)))
        fail('verification_entry_invalid',422);
    }
  }
  return {revision,version,files};
}

function frozen(activity_id,skill_id,{revision,version,files}){
  const contract={skill_id,revision,key,version,entry,files},contract_sha256=digest(contract);
  const payload={activity_id,definition_key:namespace+'.'+key,contract,contract_sha256};
  const source={repo,path:sourcePath,commit:revision};
  return {contract,contract_sha256,payload,payload_sha256:digest({source,payload})};
}

async function readCurrent(db,lock=false){
  const {rows}=await db.query(`SELECT a.id,a.status,a.activity_key,a.capability_key,a.workflow_id,a.current_definition_version_id,
    a.contract,a.contract_sha256,a.contract_source,to_jsonb(v) AS version,
    (SELECT id FROM skill_registry WHERE name=$3 AND status='active') AS active_skill_id
    FROM activities a LEFT JOIN activity_definition_versions v ON v.id=a.current_definition_version_id AND v.activity_id=a.id
    WHERE a.capability_key=$1 AND a.activity_key=$2${lock?' FOR UPDATE OF a':''}`,[namespace,key,skill]);
  if(!rows.length)return null;
  const {active_skill_id,contract_source,workflow_id,...registry}=rows[0];
  const {id,status,current_definition_version_id,contract,version:v}=registry;
  if(rows.length!==1||status!=='active'||workflow_id!==null||!active_skill_id||!v||v.id!==current_definition_version_id||v.activity_id!==id
    ||!sha(contract?.revision)||!semver(contract.version)||contract_source!==url(contract.revision)
    ||v.source_repo!==repo||v.source_path!==sourcePath||v.source_commit!==contract.revision
    ||Object.keys(contract.files??{}).length!==paths.length||!paths.every(p=>typeof contract.files[p]==='string'&&/^[0-9a-f]{64}$/.test(contract.files[p])))
    fail('verification_registration_conflict');
  const expected=frozen(id,active_skill_id,contract);
  if(registry.contract_sha256!==expected.contract_sha256||digest(contract)!==expected.contract_sha256
    ||v.contract_sha256!==expected.contract_sha256||v.payload_sha256!==expected.payload_sha256||digest(v.payload)!==digest(expected.payload))
    fail('verification_snapshot_mismatch');
  const {revision,version,files}=contract;
  return {registry:{...registry,files},binding:{activity_id:id,version_id:v.id,skill_id:active_skill_id,
    version,revision,contract_sha256:expected.contract_sha256,entry,files}};
}

export async function readSharedVerification(db){
  return await readCurrent(db)??fail('verification_not_registered',404);
}

export async function registerSharedVerification(pool,input,options){
  const requested=input?.revision;
  if(!sha(requested)||Object.keys(input).length!==1)fail('verification_input_invalid',400);
  const source=await trustedSource(requested,options);
  const db=await pool.connect();
  try{
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[namespace+'.'+key]);
    const skills=(await db.query("SELECT id FROM skill_registry WHERE name=$1 AND status='active' FOR SHARE",[skill])).rows;
    if(skills.length!==1)fail('verification_skill_not_ready');
    let result=await readCurrent(db,true);
    const id=result?.registry.id??randomUUID();
    const expected=frozen(id,skills[0].id,source);
    if(!result){
      const versionId=randomUUID();
      await db.query(`INSERT INTO activities(id,capability_key,activity_key,contract,contract_sha256,contract_source,name,status,executor_kind,backbone_version)
        VALUES($1,$2,$3,$4,$5,$6,'独立核验','active','agent','3.0')`,[id,namespace,key,expected.contract,expected.contract_sha256,url(source.revision)]);
      await db.query(`INSERT INTO activity_definition_versions(id,activity_id,payload,payload_sha256,contract_sha256,source_repo,source_path,source_commit)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[versionId,id,expected.payload,expected.payload_sha256,expected.contract_sha256,repo,sourcePath,source.revision]);
      await db.query('UPDATE activities SET current_definition_version_id=$2 WHERE id=$1 AND current_definition_version_id IS NULL',[id,versionId]);
      result=await readSharedVerification(db);
      if(result.binding.version_id!==versionId||result.binding.activity_id!==id)fail('verification_readback_failed');
    }
    if(result.binding.contract_sha256!==expected.contract_sha256)fail('verification_registration_conflict');
    await db.query('COMMIT');
    return result;
  }catch(error){
    await db.query('ROLLBACK');
    throw error;
  }finally{db.release();}
}

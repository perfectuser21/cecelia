import {resolveGitHubToken} from '../github-credentials.js';
const resolveImpactRadius=async(...args)=>(await import('../map/radius.js')).resolveImpactRadius(...args);
import {F1_IDENTITY,F1_RUNTIME_PATHS,F1_SOURCE_PATH,F1_LAYERS,SHA,sourceFailure} from './policy.js';
const protectedPaths=new Set([F1_SOURCE_PATH,...F1_RUNTIME_PATHS,...F1_LAYERS.map(layer=>`packages/brain/scripts/f1-authority/${layer}.mjs`)]);
const fail=()=>sourceFailure('F1_CANDIDATE_IMPACT_UNAVAILABLE',409);
const validPath=p=>typeof p==='string'&&p.length<=4096&&!/[\\\0\r\n]/.test(p)&&!p.startsWith('/')&&!p.split('/').some(x=>!x||x==='.'||x==='..');
function pullIdentity(pr,identity){
 if(pr?.number!==identity.pr||pr.state!=='open'||pr.merged!==false||pr.base?.repo?.full_name!==F1_IDENTITY.repo
  ||pr.base.ref!=='main'||!SHA.test(pr.base.sha||'')||pr.head?.sha!==identity.head
  ||!Number.isSafeInteger(pr.changed_files)||pr.changed_files<0||pr.changed_files>=3000)throw fail();
 return {base:pr.base.sha,head:pr.head.sha,count:pr.changed_files};
}
/** Authenticated server-side candidate diff. No task payload scope participates. */
export async function readCandidateF1Impact(db,identity,{fetchFn=globalThis.fetch,resolveToken=resolveGitHubToken,radius=resolveImpactRadius}={}){
 if(identity?.repo!==F1_IDENTITY.repo)return {required:false,provenance:{kind:'other_repository',repo:identity?.repo}};
 try{
  if(!Number.isSafeInteger(identity.pr)||identity.pr<1||!SHA.test(identity.head||''))throw fail();
  const token=await resolveToken();if(typeof token!=='string'||!token)throw fail();
  const getRepo=async path=>{const response=await fetchFn(`https://api.github.com/repos/${F1_IDENTITY.repo}/${path}`,{redirect:'error',headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(15000)});if(!response.ok)throw fail();return response.json();};
  const get=suffix=>getRepo(`pulls/${identity.pr}${suffix}`);
  const before=pullIdentity(await get(''),identity),files=[];
  const currentBase=identity.base??before.base;
  if(!SHA.test(currentBase))throw fail();
  if(identity.base!==undefined){
   const main=await getRepo('git/ref/heads/main');
   if(main?.ref!=='refs/heads/main'||main.object?.type!=='commit'||main.object.sha!==currentBase)throw fail();
   if(before.base!==currentBase){const compare=await getRepo(`compare/${before.base}...${currentBase}`);
    if(compare?.base_commit?.sha!==before.base||compare?.merge_base_commit?.sha!==before.base||compare.status!=='ahead')throw fail();}
  }
  for(let page=1;page<=31;page++){
   const batch=await get(`/files?per_page=100&page=${page}`);
   if(!Array.isArray(batch)||batch.length>100)throw fail();files.push(...batch);
   if(files.length>before.count)throw fail();
   if(batch.length<100)break;
   if(page===31)throw fail();
  }
  if(files.length!==before.count)throw fail();
  const paths=new Set(),filenames=new Set();
  for(const file of files){
   if(!validPath(file.filename)||filenames.has(file.filename)||!['added','removed','modified','renamed','copied','changed'].includes(file.status))throw fail();
   filenames.add(file.filename);paths.add(file.filename);
   if(file.status==='renamed'){if(!validPath(file.previous_filename))throw fail();paths.add(file.previous_filename);}
   else if(file.previous_filename!==undefined)throw fail();
  }
  const after=pullIdentity(await get(''),identity);if(JSON.stringify(before)!==JSON.stringify(after))throw fail();
  if(identity.base!==undefined){const main=await getRepo('git/ref/heads/main');if(main?.ref!=='refs/heads/main'||main.object?.type!=='commit'||main.object.sha!==currentBase)throw fail();}
  const changed_files=[...paths].sort(),provenance={kind:'github_pr_files',repo:identity.repo,pr:identity.pr,base_revision:currentBase,head_revision:before.head,changed_files};
  if(changed_files.some(p=>protectedPaths.has(p)))return {required:true,provenance:{...provenance,basis:'protected_f1_source'}};
  const safeDocument=path=>['README.md','CHANGELOG.md','LICENSE'].includes(path)||/^docs\/[^\0]*\.md$/.test(path);
  if(changed_files.length&&changed_files.every(safeDocument))return {required:false,provenance:{...provenance,basis:'non_executable_documentation'}};
  const impact=await radius({repo:'cecelia',base_revision:currentBase,changed_files},{db});
  if(impact?.freshness?.status!=='fresh'||!Array.isArray(impact.affected_nodes)||!Array.isArray(impact.unclaimed_files)||impact.unclaimed_files.length)throw fail();
  const required=impact.affected_nodes.some(node=>node?.capability_id==='F1'||node?.capability_id===F1_IDENTITY.capability_id);
  return {required,provenance:{...provenance,basis:'server_map_radius',freshness:impact.freshness,affected_nodes:impact.affected_nodes}};
 }catch{throw fail();}
}

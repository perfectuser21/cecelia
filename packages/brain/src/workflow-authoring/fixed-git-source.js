import { CENTRAL_REPO, readCentralBinding } from '../lib/central-workflow-bundle.js';
import { createHash } from 'node:crypto';
import { CANVAS_INITIAL_VERSION, canvasSourceFailure, sha256 } from '../lib/canvas-batch-source-policy.js';
import { AUDIO_PLANNED_SOURCE } from '../lib/audio-source-plan-policy.js';
import { validateImplementationBindings } from '../lib/implementation-bindings.js';
import { isValidRecursiveGitTree } from './fixed-git-tree.js';

const SKILL_PROFILES = Object.freeze({'perfectuser21/cecelia':'cecelia','perfectuser21/zenithjoy-workspace':'zenithjoy'});
const REPOS = new Set(Object.keys(SKILL_PROFILES));
const SHA = /^[a-f0-9]{40}$/;
const MAX_FILE = 1024 * 1024;
const DIGEST = /^[a-f0-9]{64}$/;
const fail = message => { throw Object.assign(new Error(`冻结来源：${message}`), { code:'definition_source_invalid',status:422 }); };
const CANVAS_IMAGE_SOURCE = Object.freeze({
  protocol: 'canvas-image-source-v1',
  repo: 'perfectuser21/zenithjoy-toonflow',
  revision: 'd099d780ad5c0fe76b54cc63a5ddf0034090d7a8',
  tree: 'd8c1c71fb5b94ec228b13dea92426d0973c149b2',
  items: Object.freeze({
    6: Object.freeze({
      path: 'packages/nodes/imageNode/src/imageInpaint.ts',
      blob_sha: '514d39e6389d1a568b7515346aab6d5a27af54bb',
      sha256: 'f9d8ee2f303f22b43649887cc2240ce235f199c8de968c26cf4528737bc1d76c',
    }),
    8: Object.freeze({
      path: 'packages/nodes/imageNode/src/index.vue',
      blob_sha: '55d8d055fa9f7e39113c691d09e551bc4a60ae14',
      sha256: '7c5cfeebd14e89ed4bc9976cc440b90ddd35f1407a788134a0d21698e675e01f',
    }),
  }),
});
const CANVAS_IMAGE_REQUEST_FIELDS = ['protocol', 'repo', 'revision', 'item', 'path'];
const gitSessions=new WeakMap();
const objectCache=(maxObjects,maxBytes)=>({objects:new Map(),bytes:0,maxObjects,maxBytes});
export function createFixedGitReadSession({reuseBlobs=false}={}){
  const token=Object.freeze({});
  gitSessions.set(token,{
    metadata:objectCache(64,16*MAX_FILE),
    ...(reuseBlobs?{blobs:objectCache(200,8*MAX_FILE),pending:new Map()}:{}),
  });
  return token;
}

export function validateGitSource({ repo, path, revision } = {}, { central = false } = {}) {
  if (!(REPOS.has(repo) || (central && repo === CENTRAL_REPO)) || !SHA.test(revision || '') || typeof path !== 'string'
    || path.length > 1000 || !/^[A-Za-z0-9_./-]+$/.test(path)
    || path.split('/').some(part => !part || part === '.' || part === '..')) fail('必须是允许仓库的固定commit及规范相对路径');
}

/** token 只发往固定 GitHub API；commit/tree/blob 身份均回读，禁止重定向。 */
async function readGitFile(source, { fetchFn=globalThis.fetch, resolveToken=async()=>(await import('../github-credentials.js')).resolveGitHubToken(),signal,deadline=Date.now()+60000,allowMissing=false,gitSession } = {}, central=false, fixedPin) {
  if (!fixedPin) validateGitSource(source,{central});
  const check=()=>{if(signal?.aborted||Date.now()>=deadline)throw Object.assign(Error('固定来源读取已取消或超时'),{code:'readiness_deadline_exceeded',status:503});};
  check();
  const memo=gitSession===undefined?null:gitSessions.get(gitSession);
  if(gitSession!==undefined&&!memo)fail('Git读取会话不合法');
  const {repo,path,revision}=source,token=await resolveToken();
  check();
  const credential=memo?.blobs?createHash('sha256').update(`${token}`).digest('hex'):null;
  async function get(kind,sha) {
    check();
    if (!SHA.test(sha || '')) fail('Git对象身份不合法');
    const response=await fetchFn(`https://api.github.com/repos/${repo}/git/${kind}/${sha}${kind==='trees'?'?recursive=1':''}`, {
      redirect:'error',headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${token}`},
      signal:AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(Math.max(1,Math.min(15000,deadline-Date.now())))]),
    });
    if (!response.ok) fail('GitHub对象不可读');
    // 原生 fetch 逐块限流，避免不可信超大 JSON 在解析前占满内存。
    if (response.body?.getReader) {
      const reader=response.body.getReader(),chunks=[];let size=0;
      for (;;) {
        const {done,value}=await reader.read();check();if(done)break;
        size+=value.length;if(size>16*MAX_FILE){await reader.cancel();fail('GitHub响应超过上限');}chunks.push(Buffer.from(value));
      }
      try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{fail('GitHub响应不是JSON');}
    }
    const document=await response.json();check();return document;
  }
  async function readObject(kind,sha,normalize){
    check();
    const key=JSON.stringify([repo,revision,kind,sha,credential]);
    const cache=kind==='blobs'?memo?.blobs:memo?.metadata;
    if(cache?.objects.has(key))return cache.objects.get(key);
    const pending=memo?.pending,existing=pending?.get(key);
    if(existing&&existing.signal===signal&&existing.deadline===deadline){
      const value=await existing.result;
      check();
      return value;
    }
    const load=async()=>{
      const value=normalize(await get(kind,sha));check();
      if(cache&&!cache.objects.has(key)&&cache.objects.size<cache.maxObjects){
        const size=Buffer.isBuffer(value)?value.length:Buffer.byteLength(JSON.stringify(value));
        if(cache.bytes+size<=cache.maxBytes){cache.objects.set(key,value);cache.bytes+=size;}
      }
      return value;
    };
    if(!pending||existing)return load();
    const result=load();
    pending.set(key,{result,signal,deadline});
    try{return await result;}finally{pending.delete(key);}
  }
  const commit=await readObject('commits',revision,value=>{
    if(value.sha!==revision||!SHA.test(value.tree?.sha||'')||(fixedPin?.tree&&value.tree.sha!==fixedPin.tree))fail('commit不匹配');
    if(fixedPin?.predecessor&&(value.parents?.length!==1||value.parents[0]?.sha!==fixedPin.predecessor))fail('Canvas前驱不匹配');
    return Object.freeze({sha:value.sha,tree:Object.freeze({sha:value.tree.sha})});
  });
  const tree=await readObject('trees',commit.tree.sha,value=>{
    if(value.sha!==commit.tree.sha||value.truncated||!Array.isArray(value.tree)||value.tree.some(entry=>!entry||typeof entry!=='object'||Array.isArray(entry)))fail('tree不完整');
    if (fixedPin?.completeTree && (value.truncated !== false ||
        !isValidRecursiveGitTree(commit.tree.sha, value.tree))) fail('tree摘要不完整');
    const scalar=value=>typeof value==='string'||typeof value==='number'?value:undefined;
    return Object.freeze({sha:value.sha,tree:Object.freeze(value.tree.map(entry=>Object.freeze(Object.fromEntries(['path','sha','type','mode','size'].map(key=>[key,scalar(entry?.[key])])))))});
  });
  const entries=tree.tree.filter(entry=>entry.path===path);
  if(entries.length===0&&allowMissing){check();return null;}
  if(fixedPin?.forbidPresent)fail('规划路径已被占用');
  if(entries.length!==1||entries[0].type!=='blob'||!['100644','100755'].includes(entries[0].mode))fail('文件缺失或不是常规文件');
  if(fixedPin&&entries[0].sha!==fixedPin.blob_sha)fail('Canvas固定blob不匹配');
  if(entries[0].size>MAX_FILE)fail('文件超过上限');
  const bytes=await readObject('blobs',entries[0].sha,blob=>{
    if(blob.sha!==entries[0].sha||blob.encoding!=='base64'||!Number.isSafeInteger(blob.size)||blob.size<1||blob.size>MAX_FILE
      ||typeof blob.content!=='string'||blob.content.length>2*MAX_FILE)fail('blob格式或大小非法');
    const decoded=Buffer.from(blob.content,'base64');
    if(decoded.length!==blob.size||createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${decoded.length}\0`),decoded])).digest('hex')!==blob.sha)fail('文件字节hash不匹配');
    return decoded;
  });
  check();
  return memo?.blobs?Buffer.from(bytes):bytes;
}

export async function readCanvasBatchGitFile(path, options={}, version=CANVAS_INITIAL_VERSION) {
  const { policy, identity } = version;
  const pin = Object.hasOwn(policy.blobs, path) && policy.blobs[path];
  if (!pin) throw canvasSourceFailure('canvas_source_path_unregistered', 422);
  const bytes = await readGitFile({
    repo: identity.repo, revision: identity.revision, path,
  }, options, false, { ...pin, tree: identity.tree, predecessor: policy.predecessor });
  if (!bytes || sha256(bytes) !== pin.sha256) throw canvasSourceFailure('canvas_source_digest_mismatch', 422);
  return bytes;
}

export async function verifyAudioPlannedGitBaseline(options = {}) {
  const { repo, baseline: { revision, tree }, paths } = AUDIO_PLANNED_SOURCE;
  const readOptions = {
    ...options,
    deadline: options.deadline ?? Date.now() + 60000,
    gitSession: createFixedGitReadSession(),
  };
  const mismatch = () => Object.assign(new Error('audio_source_git_mismatch'), {
    code: 'audio_source_git_mismatch', status: 422,
  });
  for (const entry of paths) {
    const planned = entry.kind === 'planned_path';
    const pin = { tree, completeTree: true, ...(planned ? { forbidPresent: true } : { blob_sha: entry.blob }) };
    let bytes;
    try {
      bytes = await readGitFile(
        { repo, revision, path: entry.path }, { ...readOptions, allowMissing: planned },
        false, pin,
      );
    } catch (error) {
      if (error.code === 'definition_source_invalid') throw mismatch();
      throw error;
    }
    if (planned ? bytes !== null : !bytes || sha256(bytes) !== entry.sha256) throw mismatch();
  }
}

export async function readCanvasImageGitFile(request, { fetchFn, resolveToken, signal, deadline } = {}) {
  if (!request || typeof request !== 'object'
    || Reflect.ownKeys(request).length !== CANVAS_IMAGE_REQUEST_FIELDS.length
    || !CANVAS_IMAGE_REQUEST_FIELDS.every(field => Object.hasOwn(request, field))) {
    fail('图片固定来源请求字段不符');
  }

  const { protocol, repo, revision, tree, items } = CANVAS_IMAGE_SOURCE;
  const { item } = request;
  const pin = Number.isInteger(item) && Object.hasOwn(items, item) && items[item];
  if (!pin || request.protocol !== protocol || request.repo !== repo
    || request.revision !== revision || request.path !== pin.path) {
    fail('图片固定来源身份不符');
  }

  const bytes = await readGitFile(
    { repo, revision, path: pin.path },
    { fetchFn, resolveToken, signal, deadline },
    false,
    { ...pin, tree },
  );
  if (sha256(bytes) !== pin.sha256) fail('图片固定来源摘要不符');
  return bytes;
}

export async function readFixedGitFile(source, options={}) {
  const bytes=await readGitFile(source,options);
  return bytes===null?null:bytes.toString('utf8');
}

/** 仅用于中央工作流及其技能。普通固定 Git 读取与手机发布包仍用各自的入口。 */
export async function readManagementFile(source,options={}){
  if(source.repo!==CENTRAL_REPO||!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\/(?:workflow\.json|SKILL\.md)$/.test(source.path))
    fail('中央管理文件路径无效');
  const bytes=await readGitFile(source,options,true);
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
}

export async function readInvocationFile(source,options={}){
  if(source.repo===CENTRAL_REPO)return readManagementFile(source,options);
  return (await readFixedImplementationBinding({...source,kind:'skill'},options)).content;
}

/** 声明身份留在绑定中，解析身份仅来自业务固定提交的锁和中央固定提交的目录。 */
export async function readFixedImplementationBinding(binding, options={}) {
  if(binding.repo===CENTRAL_REPO){
    validateGitSource(binding,{central:true});
    if(!/^sha256:[0-9a-f]{64}$/.test(binding.digest??''))fail('中央绑定缺少固定摘要');
    return readCentralBinding(binding,options);
  }
  options={...options,gitSession:options.gitSession??createFixedGitReadSession()};
  const check=()=>{
    if(options.signal?.aborted||Date.now()>=(options.deadline??Infinity))throw Object.assign(Error('固定来源读取已取消或超时'),{code:'readiness_deadline_exceeded',status:503});
  };
  const result=(bytes,resolved)=>{
    if(binding.resolved_source!==undefined&&(!resolved||Object.keys(binding.resolved_source??{}).length!==3
      ||!['repo','path','revision'].every(key=>binding.resolved_source?.[key]===resolved[key])))fail('声明的派生来源与固定Git不符');
    return {content:bytes.toString('utf8'),bytes,...(resolved?{resolved_source:resolved}:{})};
  };
  const read=async (location,central=false,allowMissing=false)=>{
    check();
    validateGitSource(location,{central});
    const key=JSON.stringify([location.repo,location.revision,location.path]);
    if(options.cache?.has(key)){
      const cached=options.cache.get(key);
      check();
      if(cached===null&&!allowMissing)fail('固定来源文件不存在');
      return cached===null?null:Buffer.from(cached);
    }
    let bytes;
    if(options.readFile || (!central && options.readBusinessFile)){
      const reader=options.readFile||options.readBusinessFile;
      try{bytes=await (allowMissing?reader(location,{allowMissing:true}):reader(location));}catch{fail('固定来源文件不可读');}
    }else bytes=await readGitFile(location,{...options,allowMissing},central);
    check();
    if(bytes===null&&allowMissing){options.cache?.set(key,null);return null;}
    if(!Buffer.isBuffer(bytes)&&typeof bytes!=='string')fail('固定来源不是文本');
    const value=Buffer.from(bytes);
    if(!value.length||value.length>MAX_FILE)fail('固定来源文件大小非法');
    options.onReadBytes?.(value.length);
    options.cache?.set(key,Buffer.from(value));
    return value;
  };
    const declared={repo:binding.repo,path:binding.path,revision:binding.revision};
    validateGitSource(declared);
    if(binding.kind!=='skill'){
      return result(await read(declared));
    }
    const lockSource={repo:binding.repo,path:'.skills-source.json',revision:binding.revision};
    let lock,catalog;
    const lockBytes=await read(lockSource,false,true);
    if(lockBytes===null)return result(await read(declared));
    try{lock=JSON.parse(lockBytes.toString('utf8'));}catch{fail('Skill来源锁非法');}
    if(lock?.version!==1||lock.repository!==CENTRAL_REPO||!SHA.test(lock.revision||'')
      ||!DIGEST.test(lock.loader_sha256||'')||typeof lock.profile!=='string'
      ||lock.profile!==SKILL_PROFILES[binding.repo])fail('Skill来源锁profile与声明仓库不匹配');
    const catalogSource={repo:CENTRAL_REPO,path:'distribution/catalog.json',revision:lock.revision};
    const catalogBytes=await read(catalogSource,true);
    try{catalog=JSON.parse(catalogBytes.toString('utf8'));}catch{fail('中央Skill目录非法');}
    const files=catalog?.profiles?.[lock.profile]?.files;
    if(catalog?.version!==1||!Array.isArray(files)||files.length>10000)fail('中央Skill目录profile非法');
    const entries=files.filter(row=>row?.path===binding.path);
    if(entries.length!==1||!DIGEST.test(entries[0].sha256||''))fail('Skill不在目录或摘要缺失');
    const resolved={repo:CENTRAL_REPO,path:entries[0].source,revision:lock.revision};
    const bytes=await read(resolved,true);
    if(createHash('sha256').update(bytes).digest('hex')!==entries[0].sha256)fail('中央Skill摘要不匹配');
    return result(bytes,resolved);
}

export async function validateFixedImplementationBindings(contract, source, options={}) {
  options={...options,gitSession:options.gitSession??createFixedGitReadSession()};
  const resolutions=new Map();
  const readBinding=async binding=>{
    const result=await readFixedImplementationBinding(binding,options);
    if(result.resolved_source)resolutions.set(JSON.stringify([binding.kind,binding.repo,binding.revision,binding.path]),result.resolved_source);
    return result.content;
  };
  const verified=await validateImplementationBindings(contract,readBinding,source,{concurrency:options.bindingReadConcurrency});
  return verified.map(binding=>{
    const resolved=resolutions.get(JSON.stringify([binding.kind,binding.repo,binding.revision,binding.path]));
    return resolved?{...binding,resolved_source:resolved}:binding;
  });
}

// 中央固定文件仍走相同的 Git commit、tree、blob 字节验证。
export function readCentralSkillFile(path,revision,options){
  return readGitFile({repo:CENTRAL_REPO,path,revision},options,true);
}

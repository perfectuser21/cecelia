import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {sha256} from './bundle.mjs';
import {investigationInvocation} from './investigation.mjs';

export const managementAccess='management-read-only/v1';
export const managementOwner=Object.freeze({tenant:'default',department:'main',role:'agent',account_ref:'brain-default'});
const service='.local/share/cecelia/native-agent/management';
const paths=new Set(['activity-authoring','workflow-verification','workflow-improvement','run-verify','workflow-authoring','skill-creator']
 .map(name=>name+'/SKILL.md'));
const reject=()=>{throw Error('native_agent_management_source_invalid');};
const profileError=()=>{throw Error('native_agent_management_profile_required');};

export function managementService(root,file,config,bundle){
 const base=path.dirname(path.dirname(root));
 if(!base.endsWith('/'+service)){
  if(config.management_node!==undefined||config.management_host_sha256!==undefined||config.state_dir.endsWith('/'+service+'/sessions'))profileError();
  return false;
 }
 const [p]=config.profiles;
 if(config.profiles.length!==1||Object.entries(managementOwner).some(([k,v])=>p[k]!==v)
   ||p.auth_mode!=='subscription'||base!==path.join(p.home,service)||config.state_dir!==path.join(base,'sessions')
   ||root!==path.join(base,'releases',bundle)||file!==path.join(root,'operator-config.json')
   ||fs.realpathSync(config.state_dir)!==config.state_dir)profileError();
 const node=config.management_node;
 if(!node||Object.keys(node).length!==2||node.path!==path.join(p.home,'.local/share/cecelia/commander-toolchain/node-v22.22.2/node')
   ||typeof node.sha256!=='string'||!/^[0-9a-f]{64}$/.test(node.sha256))profileError();
 return true;
}

function scriptNode(node){
 const stat=fs.lstatSync(node.path);
 if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o022)||fs.realpathSync(node.path)!==node.path
   ||sha256(fs.readFileSync(node.path))!==node.sha256)throw Error('native_agent_management_node_drift');
 fs.accessSync(node.path,fs.constants.X_OK);
 return node.path;
}

function checkManifest({revision,skills}){
 if(typeof revision!=='string'||!/^[0-9a-f]{40}$/.test(revision)||!Array.isArray(skills)
   ||skills.length<2||skills.length>paths.size)reject();
 const seen=new Set();
 for(const skill of skills){
  if(!skill||Object.keys(skill).length!==2||!paths.has(skill.path)||seen.has(skill.path)
   ||typeof skill.digest!=='string'||!/^sha256:[0-9a-f]{64}$/.test(skill.digest))reject();
  seen.add(skill.path);
 }
 if(!seen.has('run-verify/SKILL.md'))reject();
}

export function managementProbe(input){
 if(input.protocol!=='native-agent/v1'||input.action!=='management_ready'
    ||Object.keys(input).some(k=>!['protocol','action','model','revision','skills'].includes(k))
    ||typeof input.model!=='string'||!input.model)reject();
 checkManifest(input);
 return {...input,...managementOwner,access:managementAccess,thinking:'medium',skill_ids:[],prompt:'',run_id:'management_ready'};
}

function checkTree(dir,visit,relative=''){
 const stat=fs.lstatSync(dir);
 if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o022)||fs.realpathSync(dir)!==dir)reject();
 if(relative)visit(relative,'040000');
 for(const name of fs.readdirSync(dir)){
  const file=path.join(dir,name),key=path.posix.join(relative,name),s=fs.lstatSync(file);
  if(s.isDirectory()){checkTree(file,visit,key);continue;}
  if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||(s.mode&0o022))reject();
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
   const opened=fs.fstatSync(fd);
   if(opened.dev!==s.dev||opened.ino!==s.ino||opened.ctimeMs!==s.ctimeMs)reject();
   visit(key,(s.mode&0o111)?'100755':'100644',fs.readFileSync(fd));
  }finally{fs.closeSync(fd);}
 }
}

export function managementInputsDigest(dir){
 const rows=[];
 checkTree(dir,(key,mode,bytes)=>{if(mode!=='040000')rows.push([key,sha256(bytes)]);});
 rows.sort(([a],[b])=>a<b?-1:a>b?1:0);
 return sha256(JSON.stringify(rows));
}

function scriptRoots(skills){
 const names=new Set(skills.map(skill=>path.dirname(skill.path)));
 if(names.has('workflow-improvement'))names.add('workflow-authoring');
 if(names.has('workflow-authoring'))names.add('workflow-verification');
 if(names.has('workflow-verification'))names.add('activity-authoring');
 return [...names];
}

function checkedDirectories(home,release,{revision,skills}){
 const roots=scriptRoots(skills),git=path.join(home,'perfect21/zenithjoy-skills/.git');
 if(fs.realpathSync(git)!==git||!fs.lstatSync(git).isDirectory())reject();
 const listing=execFileSync('/usr/bin/git',['--git-dir='+git,'ls-tree','-rtz','--full-tree',revision+'^{commit}','--',...roots],{
  cwd:'/',encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:5000,
  env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',
   GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_ALLOW_PROTOCOL:'',GIT_OPTIONAL_LOCKS:'0'}
 });
 const entries=new Map(),required=new Map(skills.map(s=>[s.path,s.digest]));
 for(const record of listing.split('\0')){
  if(!record)continue;
  const match=/^(040000|100644|100755) (tree|blob) ([a-f0-9]{40})\t([\s\S]+)$/.exec(record);
  if(!match||entries.has(match[4]))reject();
  entries.set(match[4],{mode:match[1],oid:match[3]});
 }
 const visit=(key,mode,bytes)=>{
  const expected=entries.get(key);
  if(expected?.mode!==mode)reject();
  entries.delete(key);
  if(mode==='040000')return;
  const oid=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
  if(oid!==expected.oid)reject();
  if(required.has(key)){
   if(!bytes.length||bytes.length>512*1024||'sha256:'+sha256(bytes)!==required.get(key))reject();
   required.delete(key);
  }
 };
 const dirs=roots.map(name=>path.join(release,name));
 dirs.forEach((dir,index)=>checkTree(dir,visit,roots[index]));
 if(entries.size||required.size)reject();
 return dirs;
}

export function checkManagementSource(ctx,p,r){
 if(!ctx.management_service||ctx.managed_service||r.skill_ids.length||typeof r.model!=='string'
   ||p.model_aliases?.[r.model]!==r.model)profileError();
 const host=path.join(path.dirname(p.command),'codex-code-mode-host');
 const stat=fs.lstatSync(host);
 if(!stat.isFile()||![0,process.getuid()].includes(stat.uid)||(stat.mode&0o022)
   ||fs.realpathSync(host)!==host||sha256(fs.readFileSync(host))!==ctx.config.management_host_sha256)profileError();
 fs.accessSync(host,fs.constants.X_OK);
 checkManifest(r);
 const root=path.join(p.home,'.local/share/zenithjoy-skills/management-releases');
 const current=path.join(root,'current'),release=path.join(root,r.revision);
 const active=()=>fs.readlinkSync(current)===release&&fs.realpathSync(current)===release;
 if(!active())reject();
 const directories=checkedDirectories(p.home,release,r);
 const frozen={management_revision:r.revision,management_skills_sha256:sha256(JSON.stringify(r.skills))};
 const env={CECELIA_MANAGEMENT_ROOT:release,CECELIA_MANAGEMENT_NODE:scriptNode(ctx.config.management_node)};
 if(r.action==='start'){
  if(!r.prompt.trim()||typeof r.input_set!=='string'||!/^[0-9a-f]{64}$/.test(r.input_set))reject();
  frozen.management_input_set=r.input_set;
  env.CECELIA_MANAGEMENT_INPUTS=path.join(ctx.config.state_dir,'inputs',r.input_set);
  frozen.management_inputs_sha256=managementInputsDigest(env.CECELIA_MANAGEMENT_INPUTS);
  directories.push(env.CECELIA_MANAGEMENT_INPUTS);
 }
 if(!active())reject();
 return {directories,env,frozen};
}

const toml=x=>x&&typeof x==='object'?'{'+Object.entries(x).map(([k,v])=>JSON.stringify(k)+'='+toml(v)).join(',')+'}':JSON.stringify(x);

export function managementInvocation(ctx,p,r,scope){
 const {args,cwd}=investigationInvocation(ctx,p,r);
 const node=scope.env.CECELIA_MANAGEMENT_NODE;
 const filesystem=Object.fromEntries([':minimal',...scope.directories,node,cwd].map(file=>[file,'read']));
 if(process.platform==='darwin')filesystem['/System/Library/OpenSSL/openssl.cnf']='read';
 const policy={management:{filesystem,network:{enabled:false}}};
 // Astra 通过 Code Mode 调用受限 shell。沿用专用只读权限，不继承编程工具。
 for(const flag of ['unified_exec','code_mode_host']){
  const i=args.findIndex((arg,j)=>arg==='--disable'&&args[j+1]===flag);
  if(i<0)profileError();
  args[i]='--enable';
 }
 const shell=args.findIndex((x,i)=>x==='--disable'&&args[i+1]==='shell_tool');
 const permissions=args.findIndex(x=>x.startsWith('permissions='));
 const profile=args.indexOf('default_permissions="coding"');
 if(shell<0||permissions<0||profile<0)profileError();
 args[permissions]='permissions='+toml(policy);
 args[profile]='default_permissions="management"';
 args.splice(shell,2,'-c','shell_environment_policy.inherit="none"','-c',
   'shell_environment_policy.set='+toml({...scope.env,PATH:path.dirname(node)+':/usr/bin:/bin'}));
 return {args,cwd};
}

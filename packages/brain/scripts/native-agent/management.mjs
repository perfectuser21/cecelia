import fs from 'node:fs';
import path from 'node:path';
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

function checkTree(dir){
 const stat=fs.lstatSync(dir);
 if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o022)||fs.realpathSync(dir)!==dir)reject();
 for(const name of fs.readdirSync(dir)){
  const file=path.join(dir,name),s=fs.lstatSync(file);
  if(s.isDirectory())checkTree(file);
  else if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||(s.mode&0o022))reject();
 }
}

function scriptRoots(skills){
 const names=new Set(skills.map(skill=>path.dirname(skill.path)));
 if(names.has('workflow-improvement'))names.add('workflow-authoring');
 if(names.has('workflow-authoring'))names.add('workflow-verification');
 if(names.has('workflow-verification'))names.add('activity-authoring');
 return [...names];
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
 const directories=scriptRoots(r.skills).map(name=>path.join(release,name));
 const frozen={management_revision:r.revision,management_skills_sha256:sha256(JSON.stringify(r.skills))};
 const env={CECELIA_MANAGEMENT_ROOT:release,CECELIA_MANAGEMENT_NODE:scriptNode(ctx.config.management_node)};
 if(r.action==='start'){
  if(!r.prompt.trim()||typeof r.input_set!=='string'||!/^[0-9a-f]{64}$/.test(r.input_set))reject();
  frozen.management_input_set=r.input_set;
  env.CECELIA_MANAGEMENT_INPUTS=path.join(ctx.config.state_dir,'inputs',r.input_set);
  directories.push(env.CECELIA_MANAGEMENT_INPUTS);
 }
 directories.forEach(checkTree);
 for(const skill of r.skills){
  const file=path.join(release,skill.path);
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
   const stat=fs.fstatSync(fd);
   if(!stat.isFile()||stat.nlink!==1||!stat.size||stat.size>512*1024
     ||'sha256:'+sha256(fs.readFileSync(fd))!==skill.digest)reject();
  }finally{fs.closeSync(fd);}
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

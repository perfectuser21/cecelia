import {privateFile} from './native-recovery.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const execute=promisify(execFile);
const marker='<!-- shared-capabilities -->';
const idPattern=/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
function declared(bytes){
  const text=bytes.toString('utf8');
  const start=text.indexOf(marker);
  if(start<0||start!==text.lastIndexOf(marker))return [];
  const block=/^\r?\n```json\r?\n([\s\S]*?)\r?\n```(?:\r?\n|$)/.exec(text.slice(start+marker.length));
  if(!block)return [];
  try{
    const data=JSON.parse(block[1]),ids=data.shared_capabilities;
    if(Object.keys(data).length!==1||!Array.isArray(ids)||ids.length>128||
      !ids.every(id=>typeof id==='string'&&id.length<=96&&idPattern.test(id)))return [];
    return [...new Set(ids)];
  }catch{return [];}
}

const instructions=[
  '共享能力仅按当前步骤与顶层冻结 Skill 的声明交集选用，交接子 Agent 时原样传递本段。不得扩大权限或改变业务验收。',
  '在工作目录执行 node "$CECELIA_CAPABILITY_CLI" run <id> <相对输入.json>。以 evidence/capabilities.jsonl 核对本轮版本和回执。',
  '遇可修复错误时由当前 Agent 用 node "$CECELIA_CAPABILITY_CLI" show <id> 查原脚本，在工作目录连续修复候选 Python（标准输入 JSON，标准输出 JSON）。',
  '用 node "$CECELIA_CAPABILITY_CLI" propose <id> <相对候选.py> <相对输入.json> 提交独立回归。通过后仅本单试用，再用同一输入 run，禁止直接执行候选。',
  'propose 或后续 run 返回 pending:true 时，必须对照现场原件独立核实本轮实际回执与业务结果。异常时继续修复，未核实禁止接纳。',
  '稳定版 run 成功且 pending:false 时直接使用结果，禁止再次接纳。仅 pending:true 且核实正确后必须执行 node "$CECELIA_CAPABILITY_CLI" accept <id> <候选版本sha256> <相对输入.json>，使用该次回执的 version 和同一输入，确认独立重放通过且已推广，从已确认断点继续。',
  '超时、不可修复或环境不支持时回退到 Skill 原有授权流程，保留稳定版和证据，禁止重放外部写操作。',
].join('\n');

export async function prepareCapabilities({directory,workspace,runId,deadlineMs,skill,recovering=false}){
  const {CECELIA_CAPABILITY_ROOT:root,CECELIA_CAPABILITY_STORE:store,CECELIA_CAPABILITY_DIGEST:digest,
    CECELIA_CAPABILITY_SCOPE:domain,CECELIA_CAPABILITY_TENANT:tenant}=process.env;
  if(!domain||!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(domain)||
    !path.isAbsolute(root??'')||!path.isAbsolute(store??'')||!/^[a-f0-9]{64}$/.test(digest??''))return;
  const allowed=declared(skill);
  if(!allowed.length)return;
  const scope=createHash('sha256').update(JSON.stringify([domain,tenant||null])).digest('hex');
  const context=path.join(directory,'capability-context.json');
  const expected=JSON.stringify({root,digest,store,scope,workspace,runId,deadlineMs,allowed});
  if(recovering){
    if(!fs.existsSync(context))return;
    if(privateFile(context,65536)!==expected)throw Error('workflow_recovery_capability_drift');
  }else fs.writeFileSync(context,expected,{flag:'wx',mode:0o400});
  const cli=fileURLToPath(new URL('./capability-cli.mjs',import.meta.url));
  const env={CECELIA_CAPABILITY_CONTEXT:context,CECELIA_CAPABILITY_CLI:cli};
  if(recovering)return {instructions,env};
  // 启动前固定所有声明版本。只保留 CLI 的脱敏回执，不向模型注入脚本。
  const stop=Math.min(deadlineMs,Date.now()+3000);
  try{
    for(const id of allowed){
      const timeout=stop-Date.now();
      if(timeout<=0)throw Error('capability_start_timeout');
      await execute(process.execPath,[cli,'show',id],{env,cwd:workspace,timeout,killSignal:'SIGKILL'});
    }
  }catch{
    fs.unlinkSync(context);
    return;
  }
  return {instructions,env};
}

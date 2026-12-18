// 专用账号映射使用已有 Codex judge 的隔离参数。请求只能缩小权限，不能把此身份用于普通执行。
import path from 'node:path';
import {createHash} from 'node:crypto';
import { prepareCodexSession } from '../coding-workflow/lib/codex-session.mjs';
export const investigationAccess = 'coding-investigation-read-only/v1';
export function validateInvestigationAccess(request) {
  const dedicated = request.department === 'coding-investigation' || request.role === 'research' && request.access !== undefined;
  if (!dedicated && request.access === undefined) return;
  if (request.access !== investigationAccess || request.department !== 'coding-investigation' || request.role !== 'research'
    || request.skill_ids.length || Buffer.byteLength(request.prompt) > 1024 * 1024)
    throw Error('native_agent_investigation_profile_required');
}
export function investigationInvocation(ctx, profile, request) {
  const root = path.join(ctx.config.state_dir, request.run_id);
  const cwd = path.join(root,'empty-workspace');
  const output = path.join(root,'final.txt');
  const session = prepareCodexSession({cwd,
    args:['-p', request.prompt, '--disallowedTools','Bash'],
    env:{HOME:profile.home,CODING_WF_CODEX_BIN:profile.command,CODING_WF_CODEX_MODEL:profile.model_aliases[request.model]},
    nativeOptions:{access:'judge',outputLastMessage:output,codexAuth:{mode:profile.auth_mode,home:profile.codex_home}}});
  return {cwd, args:[...session.args.slice(0,-1), '--disable','code_mode_host','--disable','code_mode','-c','model_reasoning_effort='+JSON.stringify(request.thinking),'-']};
}

// 受管产品会给自己的克隆记一次项目级信任。研究 CLI 忽略用户配置并在独立空目录运行。
// 仅核对原批准字节之后、这个安装已登记产品所对应的固定追加格式。
export function countManagedTrustAppend(bytes, approvedHash, worktrees, stateDir) {
  const {root, registered}=worktrees ?? {};
  if(typeof root!=='string' || !path.isAbsolute(root) || path.normalize(root)!==root || root===path.parse(root).root
    || root===stateDir || root.startsWith(stateDir+path.sep) || stateDir.startsWith(root+path.sep)
    || !Array.isArray(registered))return 0;
  const marker=Buffer.from('\n[projects."');
  const hash=createHash('sha256');
  let from=0;
  for(let next=bytes.indexOf(marker);next>=0;next=bytes.indexOf(marker,from+1)){
    hash.update(bytes.subarray(from,next));
    from=next;
    if(hash.copy().digest('hex')!==approvedHash)continue;
    const originalLines=new Set(bytes.subarray(0,next).toString('latin1').split('\n'));
    const lines=bytes.subarray(next).toString('latin1').split('\n');
    if(lines.pop()!=='' || lines.length%3!==0)return 0;
    const seen=new Set();
    for(let i=0;i<lines.length;i+=3) {
      const heading=lines[i+1];
      if(lines[i]!=='' || lines[i+2]!=='trust_level = "trusted"' || !heading.startsWith('[projects."'+root+'/')
        || !heading.endsWith('"]') || seen.has(heading) || originalLines.has(heading))return 0;
      const relative=heading.slice(('[projects."'+root+'/').length,-2);
      const components=relative.split('/');
      const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
      if(components.at(-1)!=='repository')return 0;
      if(components.length===3 && ['workspace-managed','toonflow-managed'].includes(components[0])){
        if(!uuid.test(components[1]))return 0;
      } else if(components.length===6 && components[0]==='registered-products'){
        if(!registered.includes(components[1]+'/'+components[2]) || !uuid.test(components[3]) || !uuid.test(components[4]))return 0;
      } else return 0;
      seen.add(heading);
    }
    return seen.size;
  }
  return 0;
}

// 专用账号映射使用已有 Codex judge 的隔离参数。请求只能缩小权限，不能把此身份用于普通执行。
import path from 'node:path';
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

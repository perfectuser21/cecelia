import fs from 'node:fs';
import path from 'node:path';
import {validateAgentSelection} from './workflow-agent-bindings.mjs';

// TOML 基本字符串还须转义 DEL。档案正文只进本单文件或标准输入。
const quote = value => JSON.stringify(value).replace(/\x7f/g,'\\u007f');

export function prepareWorkflowRoles(directory, selection, activityKeys) {
  if (selection === undefined) return {args:[], prompt:''};
  validateAgentSelection(selection,activityKeys);
  const parent = selection.agents[selection.agent];
  const args = [
    '-c', 'model='+quote(parent.model),
    '-c', 'agents.default_subagent_model='+quote(parent.default_subagent_model),
    '-c', 'agents.max_threads='+String(parent.max_threads),
  ];
  const roles = path.join(directory,'roles');
  fs.mkdirSync(roles,{mode:0o700});
  const names = new Map();
  function roleFor(key) {
    const override = Object.hasOwn(selection.activities,key) ? selection.activities[key] : undefined;
    if (names.has(override)) return names.get(override);
    const agent = override ?? selection.agent;
    const profile = selection.agents[agent];
    const model = override === undefined ? parent.default_subagent_model : profile.model;
    const name = 'wf_role_'+names.size;
    const file = path.join(roles,name+'.toml');
    const contents = 'model='+quote(model)+'\ndeveloper_instructions='+quote(profile.instructions)+'\n';
    fs.writeFileSync(file,contents,{flag:'wx',mode:0o400});
    args.push('-c','agents.'+name+'={description='+quote('本单 Activity 使用档案 '+agent)+',config_file='+quote(file)+'}');
    names.set(override,name);
    return name;
  }
  const assignments = Object.fromEntries(activityKeys.map(key => [key,roleFor(key)]));
  const prompt = [
    '本单主 Agent 档案 '+selection.agent,
    parent.instructions,
    '本单 Activity → agent_type：'+JSON.stringify(assignments),
    '按 Workflow Skill 分派时，调用 spawn_agent，指定 fork_turns=none 和上表对应的 agent_type，不传 model。将本步所需的主机使用说明与授权边界一并交接，不传凭据。用 wait_agent 等到实际交付，核实回执后继续。',
    '',
  ].join('\n');
  return {args,prompt};
}

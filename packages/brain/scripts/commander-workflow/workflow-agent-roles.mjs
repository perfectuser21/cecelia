import {privateFile} from './native-recovery.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {validateAgentSelection} from './workflow-agent-bindings.mjs';

// TOML 基本字符串还须转义 DEL。档案正文只进本单文件或标准输入。
const quote = value => JSON.stringify(value).replace(/\x7f/g,'\\u007f');

export function prepareWorkflowRoles(directory, selection, activityKeys, capabilityInstructions, recovering=false) {
  if (selection === undefined) return {args:[], prompt:''};
  validateAgentSelection(selection,activityKeys);
  const parent = selection.agents[selection.agent];
  const args = [
    '-c', 'model='+quote(parent.model),
    '-c', 'agents.default_subagent_model='+quote(parent.default_subagent_model),
    '-c', 'agents.max_threads='+String(parent.max_threads),
  ];
  const roles = path.join(directory,'roles');
  if(!recovering)fs.mkdirSync(roles,{mode:0o700});
  const names = new Map();
  function roleFor(key) {
    const override = Object.hasOwn(selection.activities,key) ? selection.activities[key] : undefined;
    if (names.has(override)) return names.get(override);
    const agent = override ?? selection.agent;
    const profile = selection.agents[agent];
    const model = override === undefined ? parent.default_subagent_model : profile.model;
    const name = 'wf_role_'+names.size;
    const file = path.join(roles,name+'.toml');
    const contents = 'model='+quote(model)+'\ndeveloper_instructions='+quote([profile.instructions,capabilityInstructions].filter(Boolean).join('\n'))+'\n';
    if(recovering){
      if(privateFile(file,1024*1024)!==contents)throw Error('workflow_recovery_role_drift');
    }else fs.writeFileSync(file,contents,{flag:'wx',mode:0o400});
    args.push('-c','agents.'+name+'={description='+quote('本单 Activity 使用档案 '+agent)+',config_file='+quote(file)+'}');
    names.set(override,name);
    return name;
  }
  const assignments = Object.fromEntries(activityKeys.map(key => [key,roleFor(key)]));
  const prompt = [
    '本单主 Agent 档案 '+selection.agent,
    parent.instructions,
    '本单 Activity → agent_type：'+JSON.stringify(assignments),
    '按 Skill 分派时用 spawn_agent，指定 fork_turns=none 和对应 agent_type，不传 model。',
    '',
  ].join('\n');
  return {args,prompt};
}

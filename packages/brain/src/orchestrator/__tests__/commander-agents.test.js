import {expect,test,vi} from 'vitest';
import {createAgentsCommander} from '../commander-agents.js';

test('API Commander 只输出待校验决策并记录调用，不把密钥放入模型输入',async()=>{
 const beginCall=vi.fn(()=>({call_id:'call'})),finishCall=vi.fn(),invoke=vi.fn(async()=>({text:'{"action":"pause"}',cleanupStatus:'deleted'}));
 const decide=createAgentsCommander({apiKey:'fixture-secret',model:'fixture-model',ledger:{beginCall,finishCall},invoke});
 await expect(decide({sequence:1,input:{}},{timeoutMs:5000})).resolves.toEqual({action:'pause'});
 expect(invoke).toHaveBeenCalledOnce();expect(invoke.mock.calls[0][0].prompt).not.toContain('fixture-secret');
 expect(beginCall).toHaveBeenCalledWith(expect.objectContaining({provider:'openai_agents',auth_mode:'api',role:'commander'}));
 expect(finishCall).toHaveBeenCalledWith('call',expect.objectContaining({status:'completed',dispatch_status:'dispatched',usage:null}));
});

test('会话清理未确认不能把 API 决策判为成功',async()=>{
 const finishCall=vi.fn(),invoke=vi.fn(async()=>({text:'{"action":"complete"}',cleanupStatus:'unconfirmed'}));
 const decide=createAgentsCommander({apiKey:'fixture-secret',model:'fixture-model',ledger:{beginCall:()=>({call_id:'call'}),finishCall},invoke});
 await expect(decide({sequence:1,input:{}},{timeoutMs:5000})).rejects.toThrow('agents_commander_cleanup_unconfirmed');
 expect(finishCall).toHaveBeenCalledWith('call',expect.objectContaining({status:'unknown'}));
});

test('Commander 不把输入中的凭据字段发送给 API',async()=>{
 const invoke=vi.fn(),decide=createAgentsCommander({apiKey:'fixture-secret',model:'fixture-model',invoke});
 await expect(decide({sequence:1,input:{password:'do-not-send'}},{timeoutMs:5000})).rejects.toThrow('workflow_parent_input_private');
 expect(invoke).not.toHaveBeenCalled();
});

test('API 主 Agent 加载独立的 Workflow Skill，派发动作仍须经原协议校验',async()=>{
 const invoke=vi.fn(async()=>({text:'{"action":"dispatch","activity_key":"digest"}',cleanupStatus:'deleted'}));
 const workflowSkill='读取冻结输入，派发 digest 活动。';
 const decide=createAgentsCommander({apiKey:'fixture-secret',model:'fixture-model',workflowSkill,invoke});
 await expect(decide({sequence:1,input:{}},{timeoutMs:5000})).resolves.toMatchObject({action:'dispatch',activity_key:'digest'});
 expect(invoke.mock.calls[0][1]).toEqual({name:'workflow',files:[{path:'SKILL.md',content:workflowSkill}]});
 expect(invoke.mock.calls[0][0].prompt).not.toContain('fixture-secret');
});

import {createHash} from 'node:crypto';

const originalFetch=globalThis.fetch;
const endpoint='https://api.openai.com/v1/agents/sessions';
const session='sess_fixture',turn='turn_fixture';
globalThis.fetch=async (url,options={})=>{
 if(String(url)===`${endpoint}/${session}`&&options.method==='DELETE')
  return Response.json({id:session,object:'agent.session.deleted',deleted:true});
 if(String(url)!==endpoint)return originalFetch(url,options);
 const request=JSON.parse(options.body),prompt=JSON.parse(request.input);
 const files=request.environment?.files??[];
 const skill=files.find(file=>file.path.endsWith('/fixture/workflow/SKILL.md'));
 if(!skill||!Buffer.from(skill.data,'base64').toString('utf8').includes('协议输入'))throw Error('fixture_skill_missing');
 const digest=createHash('sha256').update(prompt.input.challenge).digest('hex');
 const result={task_id:prompt.task_id,run_id:prompt.run_id,status:'completed',summary:'摘要已计算',
  run_review:{task_id:prompt.task_id,run_id:prompt.run_id,goal_met:true,issues:[],suggestion:'保留核验记录'},
  evidence:[{ref:'fixture:sha256:'+digest}],deliveries:[{activity_key:'digest',outputs:{sha256:digest}}]};
 const events=[{type:'agent.session.created',session:{id:session}},
  {type:'agent.session.turn.created',session_id:session,turn:{id:turn,subagent_id:null}},
  {type:'agent.session.turn.output_text.done',session_id:session,turn_id:turn,item_id:'msg_0',output_index:0,content_index:0,text:JSON.stringify(result)},
  {type:'agent.session.turn.completed',session_id:session,turn:{id:turn,subagent_id:null,status:'completed'}}];
 return new Response(events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''),{status:201,headers:{'Content-Type':'text/event-stream'}});
};

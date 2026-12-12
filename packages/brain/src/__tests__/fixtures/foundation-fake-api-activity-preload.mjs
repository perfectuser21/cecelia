const original=globalThis.fetch,root='https://api.openai.com/v1/agents/sessions',session='sess_fixture',turn='turn_fixture';
const action={type:'function_call',turn_id:turn,call_id:'call_fixture',name:'worker_tool',arguments:{kind:'diagnostic',args:[]}};
const event=(type,value={})=>({type,session_id:session,...value});
globalThis.fetch=async(url,options={})=>{
 const target=String(url);
 if(target===root&&options.method==='POST'){
  const body=JSON.parse(options.body),tool=Boolean(body.agent.tools),request=tool?null:JSON.parse(body.input).request;
  const files=body.environment?.files??[];
  const skill=files.find(f=>f.path==='/workspace/capabilities/'+(tool?'activity':'workflow')+'/SKILL.md');
  if(!skill||!Buffer.from(skill.data,'base64').toString().includes(tool?'fixture-activity':'fixture-commander'))
   throw Error('wrong_task_skill');
  const output=tool?JSON.stringify({outputs:{ok:true}}):JSON.stringify({protocol:request.protocol,run_id:request.run_id,
   definition_sha256:request.definition_sha256,sequence:request.sequence,state_sha256:request.state_sha256,...request.allowed_actions[0],reason:'fixture'});
  const events=[{type:'agent.session.created',session:{id:session}},event('agent.session.turn.created',{turn:{id:turn,subagent_id:null}}),
   ...(tool?[event('agent.session.requires_action',{session:{id:session,required_actions:[action]}})]:[]),
   event('agent.session.turn.output_text.done',{turn_id:turn,item_id:'m',output_index:0,content_index:0,text:output}),
   event('agent.session.turn.completed',{turn:{id:turn,subagent_id:null,status:'completed'}})];
  return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''));
 }
 if(target===`${root}/${session}`&&!options.method)return Response.json({id:session,required_actions:[action]});
 if(target===`${root}/${session}/events`&&options.method==='POST')return new Response(null,{status:202});
 if(target===`${root}/${session}`&&options.method==='DELETE')return Response.json({id:session,object:'agent.session.deleted',deleted:true});
 return original(url,options);
};

import {expect,test} from 'vitest';
import {activityTransitions} from '../activity-transitions.mjs';

function scenario({gate=false,safe=true,deadline=Infinity}={}){
  const runtime={phase:'source',max_attempts:2,retry_safe:safe,
    on_status:{done:'next',empty:'stop',partial:'next',retry:'retry',failed:'stop',needs_review:'pause'}};
  const activities=['collect','process','release'].map(key=>({key,failure:{retryable:['timeout']},
    runtime:{...runtime,phase:key==='release'?'finalize':'source'}}));
  const ledger=new Set(),events=[],history=[];
  const instances=gate?[{key:'stage',after:'collect'},{key:'final',after:'release'}]:[];
  const flow=activityTransitions({activities},{instances,passed:key=>ledger.has(key)},deadline);
  function dispatch(id,action,details={},threadId='owner'){
    const response=flow.report('owner',{threadId,tool:flow.tool.name,arguments:{id,action,...details}},
      event=>history.push(event.input),event=>events.push(event));
    return response.success?JSON.parse(response.contentItems[0].text):null;
  }
  return {flow,dispatch,events,history,ledger};
}

const retry={status:'retry',reason_code:'timeout',execution_stopped:true,external_effect:'none'};
test('显式安全重试只允许一次，不增加 Brain 派单或重复开始',()=>{
  const {dispatch,events}=scenario();
  expect(dispatch('collect','start',{},'child')).toBeNull();
  dispatch('collect','start');
  expect(dispatch('collect','fail',retry)).toEqual({route:'retry',next:'collect',attempt:2});
  expect(dispatch('collect','fail',retry).route).toBe('review');
  expect(dispatch('process','start')).toBeNull();
  expect(events).toEqual([{id:'collect',action:'start'}]);
});
test.each([[false,retry],[true,{...retry,external_effect:'confirmed'}],[true,{...retry,execution_stopped:undefined}],
  [true,{...retry,reason_code:'other'}],[true,{...retry,status:'needs_review',reason_code:'script_failed'}]])(
  '非安全重试保持原步 %j %j',(safe,details)=>{
    const {dispatch}=scenario({safe});
    dispatch('collect','start');
    expect(dispatch('collect','fail',details).route).toBe('review');
  });
test('脚本失败转原子活动接管，交件遵循显式 partial 路由',()=>{
  const {dispatch}=scenario();
  dispatch('collect','start');
  expect(dispatch('collect','fail',{...retry,status:'failed',reason_code:'script_failed'}).route).toBe('takeover');
  expect(dispatch('collect','fail',{status:'partial'})).toBeNull();
  expect(dispatch('collect','delivered',{status:'partial'}).next).toBe('process');
});
test('未停止、效果未知拒绝默认完成，需原活动明确补证',()=>{
  const {dispatch}=scenario();
  dispatch('collect','start');
  expect(dispatch('collect','delivered',{execution_stopped:false}).route).toBe('review');
  expect(dispatch('release','start')).toBeNull();
  expect(dispatch('collect','delivered').route).toBe('review');
  expect(dispatch('collect','delivered',{execution_stopped:true,external_effect:'unknown'}).route).toBe('review');
  expect(dispatch('collect','delivered').route).toBe('review');
  expect(dispatch('collect','delivered',{external_effect:'confirmed'}).next).toBe('process');
});
test('核验前后只读持久账恢复，未过核验不能启动依赖步骤',()=>{
  const {flow,dispatch,ledger,history}=scenario({gate:true});
  dispatch('collect','start');dispatch('collect','delivered');
  expect(dispatch('process','start')).toBeNull();
  ledger.add('stage');dispatch('process','start');dispatch('process','delivered');
  const resumed=scenario({gate:true});
  expect(()=>history.forEach(row=>resumed.flow.restore(row))).toThrow();
  const good=scenario({gate:true});
  good.ledger.add('stage');history.forEach(row=>good.flow.restore(row));
  good.dispatch('release','start');
  expect(good.dispatch('release','delivered').instance_key).toBe('final');
  expect(()=>good.flow.requireComplete()).toThrow();
  good.ledger.add('final');good.flow.requireComplete();
  expect(()=>flow.requireComplete()).toThrow();
});
test('补证无果只可安全收尾，不能把收尾结果当作整单通过',()=>{
  const {dispatch,flow}=scenario({gate:true});
  dispatch('collect','start');dispatch('collect','delivered');
  expect(dispatch('release','start').route).toBe('continue');
  dispatch('release','delivered');
  expect(()=>flow.requireComplete()).toThrow();
});
test('业务过期不得开新步骤，保留安全收尾',()=>{
  const {dispatch,flow}=scenario({deadline:1});
  expect(dispatch('collect','start')).toBeNull();
  expect(dispatch('release','start').next).toBe('release');
  dispatch('release','delivered');
  expect(()=>flow.requireComplete()).toThrow();
});

test('失败要求停止时跳过剩余业务，收尾成功也不能交付',()=>{
  const {dispatch,flow}=scenario();
  dispatch('collect','start');
  expect(dispatch('collect','fail',{status:'failed'})).toEqual({route:'next',next:'release'});
  expect(dispatch('process','start')).toBeNull();
  dispatch('release','start');
  expect(dispatch('release','delivered').route).toBe('review');
  expect(()=>flow.requireComplete()).toThrow();
});

test.each([{on_status:{failed:'next',needs_review:'pause'}},{on_failure:'continue'}])(
  '合同允许失败继续时，只有明确已停止且无副作用才推进 %j',policy=>{
    const activities=[{key:'optional',runtime:policy},{key:'required',runtime:{}}];
    const flow=activityTransitions({activities},{instances:[]},Infinity);
    const send=args=>JSON.parse(flow.report('owner',{threadId:'owner',tool:flow.tool.name,
      arguments:{id:'optional',...args}},()=>{},()=>{}).contentItems[0].text);
    send({action:'start'});
    expect(send({action:'fail',external_effect:'unknown'}).route).toBe('review');
    expect(send({action:'fail',external_effect:'none',execution_stopped:true}).next).toBe('required');
  });

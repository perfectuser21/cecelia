import {qiumiEnv} from './env.js';
import {nativeAgentBody} from '../lib/native-agent-protocol.js';
import {loadRegistryPool,cheapGates} from './cheap-gates.js';
import {parseExecParams} from './exec-params.js';
import {loadNativeAgentSettings} from '../lib/native-agent-settings.js';
import {resolvePhone,currentAccountOf,unresolvedNote,deviceLineValues} from './phone-resolver.js';

function matchesAccount(requested, account) {
  const value = String(requested).replace(/^抖音(?:账号|号)?[ \t]*[：:][ \t]*/, '').trim().toLowerCase();
  return Boolean(value) && [account?.id, account?.nickname]
    .some(field => String(field ?? '').trim().toLowerCase() === value);
}

function bindNotionPhone(selection, body, requestedDevice, accountLines, rows) {
  const blocked = (reason, note) => ({ decision: { outcome: 'blocked', reason, note } });
  if (selection.error) return blocked('notion_phone_selection_invalid', selection.error);
  const phone = rows.find(row => row.enabled !== false && row.serial === selection.serial && row.host);
  if (!phone) return blocked('notion_phone_unavailable', '所选设备未在 Brain 手机台账启用，或未绑定控制主机。');
  const deviceRequests = [...deviceLineValues(body), ...(requestedDevice ? [requestedDevice] : [])];
  if (deviceRequests.some(value => resolvePhone('设备：' + value, rows).phone?.serial !== phone.serial)) {
    return blocked('notion_phone_device_conflict', '正文指定的设备和「设备」选择不一致，请确认后重新委派。');
  }
  const accountRequests = [selection.account, ...accountLines].filter(Boolean);
  if (accountRequests.some(value => !matchesAccount(value, currentAccountOf(phone)))) {
    return blocked('notion_phone_account_mismatch', '指定的抖音号或昵称和所选设备当前登记的账号不一致，请核对后重新委派。');
  }
  return { phone };
}

export async function routeNativeQiumiTask(task,{pool,env={}}){
 const settings=loadNativeAgentSettings(env),routing=qiumiEnv(env);
 const registry=await loadRegistryPool((sql,args)=>pool.query(sql,args));
 let body;try{body=nativeAgentBody(task);}catch(error){return {outcome:'blocked',reason:error.message};}
 const params=parseExecParams(body,{nativeAgent:true});
 if(params.errors.length)return {outcome:'fail',reason:'native_agent_parameters_invalid',detail:params.errors.join(',')};
 const cheap=cheapGates(task,registry,{...env,departments:env.departments??routing.departments,deviceKeywords:env.deviceKeywords??routing.deviceKeywords});
 const deviceRequest=params.device??task.payload?.device_serial;
 const accountLines=[...body.matchAll(/^[ \t]*[-*•]?[ \t]*(?:抖音账号|抖音号)[ \t]*[：:][ \t]*([^\r\n]+)$/gm)].map(line=>line[1].trim()).filter(Boolean);
 const selection=task.payload?.notion_phone_selection;
 let phone;
 if(selection){
  const binding=bindNotionPhone(selection,body,deviceRequest,accountLines,registry.phoneRows);
  if(binding.decision)return binding.decision;
  phone=binding.phone;
 }else{
  const resolution=deviceRequest?resolvePhone('手机：'+deviceRequest,registry.phoneRows):cheap.phoneResolution;
  phone=resolution?.status==='unique'?resolution.phone:null;
  if(phone&&accountLines.some(account=>!matchesAccount(account,currentAccountOf(phone))))phone=null;
  if((deviceRequest||cheap.isDevice||accountLines.length)&&!phone)return {outcome:'unresolved',reason:'device_unresolved',detail:{reason:'native_device_identity_required',requested:deviceRequest??null,candidates:resolution?.candidates??[]},note:unresolvedNote(registry.phoneRows)};
 }
 const relations=task.payload?.qiumi_source?.agent_workflow_ids??[];
 if(relations.length&&!params.agent&&!cheap.department&&!cheap.agentRef)return {outcome:'blocked',reason:'native_agent_agent_binding_required'};
 const department=params.agent??cheap.department??cheap.agentRef??settings.default_department??'main';
 const hint=phone?{is_device:true,serial:phone.serial,host:phone.host??null,profile:phone.profile??null,account:currentAccountOf(phone),requested:selection?.serial??deviceRequest??null}:null;
 return {outcome:'agent',department,kind:'agent',engine:'native-agent',model:params.model??null,payloadPatch:{
  provider:'native-agent',qiumi_department:department,qiumi_kind:'agent',
  ...(phone?{device_serial:phone.serial}:{}),
  qiumi_route:{source:'native-agent',device_hint:hint,decided_at:new Date().toISOString()},
  model:params.model??null,thinking:params.thinking??null,timeout_sec:params.timeoutSec??null,acceptance:params.acceptance??null,
 }};
}

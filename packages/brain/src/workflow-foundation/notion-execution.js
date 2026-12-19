import {foundationError,requireFoundation} from './foundation-validation.js';

const executionModes = new Map([
  ['自动','auto'], ['Auto','auto'], ['订阅','subscription'], ['Subscription','subscription'], ['API','api-only'],
]);

function readExecutionMode(property) {
  if (property === undefined || property?.select === null) return 'auto';
  const mode = executionModes.get(property?.select?.name);
  if (!mode) throw foundationError('notion_execution_mode_invalid',400);
  return mode;
}

export function resolveFoundationAuth(mode,environment){
 requireFoundation(['production','staging'].includes(environment)&&['auto','subscription','api-only'].includes(mode),'foundation_auth_mode_invalid',400);
 return mode==='auto'?(environment==='production'?'api-only':'subscription'):mode;
}

// 正式派单只传入已核对的发布环境，不接受任务正文指定的环境。
export function bindNotionExecution(modeProperty,environment) {
  const executionMode=readExecutionMode(modeProperty);
  return {executionMode,resolvedAuthMode:resolveFoundationAuth(executionMode,environment)};
}

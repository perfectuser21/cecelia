import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const invalid=()=>{throw Error('foundation_managed_resource_invalid');};
const sha=value=>createHash('sha256').update(value).digest('hex');
// 仅从 Worker 配置所固定的宿主文件读取；订单和 Skill 的目录不能提供身份。
function pinned(ref,config) {
  if(!ref || !path.isAbsolute(ref.path??'') || !/^[a-f0-9]{64}$/.test(ref.sha256??'')) invalid();
  const file=fs.realpathSync(ref.path);
  if(file!==ref.path || [config.state_root,config.bundle_root].some(root=>{
    const relative=path.relative(fs.realpathSync(root),file);
    return relative!== '..' && !relative.startsWith('..'+path.sep);
  })) invalid();
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile() || stat.uid!==process.getuid() || (stat.mode&0o077) || stat.nlink!==1 || stat.size>4194304) invalid();
    const bytes=fs.readFileSync(fd);
    if(sha(bytes)!==ref.sha256) invalid();
    return JSON.parse(bytes);
  } finally {fs.closeSync(fd);}
}
function identity(value) {
  if(typeof value!=='string'||!value.trim()||value.length>256||/[\x00-\x1f\/\\]/.test(value))invalid();
  return value;
}
export function managedContext(job,config) {
  const binding=job.managed_binding;
  if(binding===undefined)return;
  if(!/^[\w.-]{1,100}$/.test(binding.key??'') || binding.key!==job.input.binding_key || job.machine_id!==config.machine_id)invalid();
  const source=pinned(config.managed_resource_source,config);
  if(!['managed-resource-bindings/v1','leadgen-host-config/v1'].includes(source.schema)
      || source.machine_id!==job.machine_id || !Object.hasOwn(source.bindings??{},binding.key)) invalid();
  const context=source.bindings[binding.key].context;
  if(!binding.tenant_id || context?.tenant_id!==binding.tenant_id)invalid();
  if(job.input.phone_selection && job.input.phone_selection.serial!==context.serial)invalid();
  return context;
}

export function projectManagedBinding(job,config) {
  const context=managedContext(job,config);
  if(!context)return;
  const binding=job.managed_binding;
  const {endpoint}=pinned({path:context.adb_host_config,sha256:context.adb_host_config_sha256},config);
  const match=/^tcp:127\.0\.0\.1:(\d{1,5})$/.exec(endpoint);
  if(!match || Number(match[1])<1 || Number(match[1])>65535)invalid();
  return {schema:'managed-device-assignment/v1',task_id:job.task_id,run_id:job.run_id,
    machine_id:job.machine_id,binding_key:binding.key,tenant_id:binding.tenant_id,
    company_id:identity(context.company_id),account:identity(context.account),host:identity(context.host),
    ...(context.profile===undefined?{}:{profile:identity(context.profile)}),
    ...(config.resource_lease_adapter?{lease_management:{local:"worker",central:"caller"}}:{}),
    device_binding:{device_name:identity(context.serial),adb_serial:identity(context.adb_serial),adb_port:Number(match[1])},
    source_sha256:config.managed_resource_source.sha256};
}

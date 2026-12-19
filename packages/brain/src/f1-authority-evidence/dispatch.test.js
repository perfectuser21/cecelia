import {createHash,createHmac} from 'node:crypto';
import {afterEach,describe,it,expect,vi} from 'vitest';
vi.mock('../machine-registry.js',()=>({resolveMachineId:value=>value,resolvePrimaryWorkerId:()=> 'fixture-machine'}));
vi.mock('../execution-directory/directory.js',()=>({MANAGED_CODING_PROFILE:'coding',WORKSPACE_CODING_PROFILE:'workspace',WORKSPACE_CODING_QA_PROFILE:'workspace-qa',endpointValid:()=>true,directory:{current:()=>({version:1}),targets:()=>[{machine:'fixture-machine',provider:'codex',account:'fixture-account'}],matches:()=>true}}));
vi.mock('../execution-directory/store.js',()=>({authorize:async(_pool,_identity,work)=>work({node:{endpoints:{worker:'http://127.0.0.1:18999'}}})}));
import {dispatchCodingQa} from '../execution-directory/coding-worker.js';
const token='fixture-coding-qa-token-with-32-characters';
const task={id:'aa1f01f5-b4de-4955-993b-407f95e4a8bf',payload:{},result:{ship_candidate:{actor:'fixture-developer'}}};
const candidate={repo:'perfectuser21/cecelia',pr:41,base:'d'.repeat(40),head:'a'.repeat(40)};
afterEach(()=>vi.unstubAllGlobals());
function transport(){vi.stubGlobal('fetch',vi.fn(async(_url,options)=>{
 const identity=JSON.parse(options.body),receipt={schema_version:'fleet-coding-qa-start/v1',...identity,status:'accepted'};
 return new Response(JSON.stringify({receipt,signature:createHmac('sha256',token).update(JSON.stringify(receipt)).digest('hex')}),{status:202});
}));}
const launch=authority_digest=>dispatchCodingQa({pool:{},task,candidate:{...candidate,...(authority_digest===undefined?{}:{authority_digest})},action:'start',token});
describe('F1 authority-bound QA dispatch identity',()=>{
 it('keeps the exact prior non-F1 run hash',async()=>{transport();
  const result=await launch();const hash=createHash('sha256').update(JSON.stringify([task.id,null,'fixture-developer',candidate.repo,41,candidate.base,candidate.head])).digest('hex');
  expect(result.run_id).toBe(`${hash.slice(0,8)}-${hash.slice(8,12)}-${hash.slice(12,16)}-${hash.slice(16,20)}-${hash.slice(20,32)}`);
 });
 it('is idempotent for the same authority and changes run identity for a new authority',async()=>{transport();
  const first=await launch('1'.repeat(64)),again=await launch('1'.repeat(64)),advanced=await launch('2'.repeat(64));
  expect(again.run_id).toBe(first.run_id);expect(advanced.run_id).not.toBe(first.run_id);
 });
 it('transports the exact authority digest inside the worker pin and signed receipt',async()=>{transport();
  const result=await launch('1'.repeat(64));expect(result.authority_digest).toBe('1'.repeat(64));
  expect(JSON.parse(fetch.mock.calls[0][1].body).authority_digest).toBe('1'.repeat(64));
 });
 it('rejects malformed authority digests before dispatch',async()=>{transport();await expect(launch('not-a-digest')).rejects.toThrow('coding_authority_invalid');});
});

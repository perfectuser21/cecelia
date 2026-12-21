// 子进程中模拟身份检查、用例库与模型；不读取或创建签名密钥，也不登记用例。
const fs = require('node:fs');
const crypto = require('node:crypto');
const moduleApi = require('node:module');
const {pathToFileURL} = require('node:url');
module.exports = (work, root) => {
const fakeCases=`export const WORKSPACE_QA_REPO='perfectuser21/zenithjoy-workspace';export const POSTGRES_PROFILE='postgres-1g';export const CECELIA_QA_REPO='perfectuser21/cecelia';export const isBuiltInQaRepository=()=>false;export const isBoundProtectedCriterion=()=>false;export const selectProtectedCase=()=>null;export const casePin=()=>'';export const protectedCaseDefinition=()=>null;export const markdownHeadingFixture=()=>'';export const createPotetoQaCaseRegistry=()=>({read(){throw Error('poteto_qa_case_unknown')}});`;
const fakeProbe=`export const POTETO_QA_REGISTRY_ROOT='/nonexistent-test-registry';export const readCaseAuthorQaManifest=repo=>({repo,image:'sha256:'+ 'c'.repeat(64),schema_version:'poteto-qa-cases/v3',registrations:[]});export const readRegisteredQaRepository=repo=>({repo,base_branch:'main'});export const manifestHasQaCase=()=>false;`;
const fakeCodex=`export const createPotetoQaRunRevision=()=>{throw Error('unexpected-final-probe')};export const createReadOnlyQaSession=()=>async prompt=>{const input=JSON.parse(prompt),changes=input.changes,source=changes.find(x=>x.path==='src/late.js');let obs={found:!!source,count:changes.length};if(process.env.QA_CLI_FIXTURE_MODE==='source')obs.entry=source?.source;if(process.env.QA_CLI_FIXTURE_MODE==='budget'){const heavy=changes.find(x=>x.path==='src/heavy.js'),bytes=changes.map(x=>Buffer.byteLength(x.patch??''));obs={...obs,sourceFirst:changes[0]?.path==='src/late.js',sourceComplete:source?.truncated===false&&source?.patch===['@@ -0,0 +1,1 @@','+export const note = \"真实源码完整\";',''].join(String.fromCharCode(10)),heavyTruncated:heavy?.truncated===true&&Buffer.byteLength(heavy?.patch??'')===16384,validUtf8:changes.every(x=>!x.patch?.includes('�')),allFlags:changes.every(x=>typeof x.truncated==='boolean'),maxBytes:Math.max(...bytes),totalBytes:bytes.reduce((a,b)=>a+b,0),emptyTruncated:changes.some(x=>x.patch===''&&x.truncated===true)};}process.stdout.write('OBS:'+JSON.stringify(obs)+'\\n');throw Error('fixture-model-stop')};`;
const fakeMarked=`export const marked=new Proxy({}, {get(){throw Error('unexpected-marked-use')}});`;
const replacements={'./poteto-qa-cases.mjs':fakeCases,'./poteto-qa-probe.mjs':fakeProbe,'./poteto-qa-codex.mjs':fakeCodex,'marked':fakeMarked};
const loader=`const replacements=${JSON.stringify(replacements)};export async function resolve(s,c,n){if(c.parentURL?.endsWith('/poteto-qa-probe.mjs'))return n(s,c);if(Object.hasOwn(replacements,s))return {url:'data:text/javascript,'+encodeURIComponent(replacements[s]),shortCircuit:true};return n(s,c)}`;
moduleApi.register('data:text/javascript,'+encodeURIComponent(loader),pathToFileURL(work+'/'));
const policy=require(root+'scripts/fleet-worker/coding-runner.cjs');policy.requireProtectedParents=()=>{};
const oldOpen=fs.openSync;fs.openSync=function(file,...args){return oldOpen.call(this,file==='/usr/local/etc/cecelia/poteto-qa-case-review-key.pem'?work+'/fixture/review.pem':file,...args)};
crypto.createPrivateKey=()=>({asymmetricKeyType:'ed25519'});moduleApi.syncBuiltinESMExports();
};

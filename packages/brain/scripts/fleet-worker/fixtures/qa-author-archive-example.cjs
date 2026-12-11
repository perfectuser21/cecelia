const assert = require('node:assert/strict');
const {pathToFileURL} = require('node:url');
// 仅验证无 node_modules 归档中的入口导入；不验证分页或正式验收。
(async () => {
 const url = pathToFileURL(process.cwd() + '/packages/brain/scripts/fleet-worker/poteto-qa-author.mjs');
 const {authorMissingCases} = await import(url);
 assert.equal(typeof authorMissingCases, 'function');
 console.log('pass');
})().catch(error => { console.error(error); process.exitCode = 1; });

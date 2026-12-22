import {posix} from 'node:path';
import {createHash} from 'node:crypto';
import {fail,readContextData} from './qa-author-errors.mjs';

// 完整核对清单与补丁后，再读取绑定到候选提交的源码。
export async function readCandidateChanges(ledger,binding,count,missing) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 1000
    || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(binding.repo)
    || !Number.isSafeInteger(binding.pr) || binding.pr < 1) fail(82,'changes_unavailable');
  const files = [], names = new Set();
  const validPath = name => typeof name === 'string' && Buffer.byteLength(name) <= 512 && !!name && !name.startsWith('/')
    && !name.includes('\\') && !/[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(name) && !name.split('/').some(part => !part || part === '.' || part === '..')
    && !/(^|\/)(\.env(?:\.|$)|[^/]+\.(?:pem|key|p12|pfx)$)/i.test(name);
  for (let page = 1; files.length < count; page++) {
    const batch = await readContextData(() => ledger.readGitHub(`/repos/${binding.repo}/pulls/${binding.pr}/files?per_page=100&page=${page}`));
    if (!Array.isArray(batch) || batch.length !== Math.min(100,count-files.length)) fail(82,'changes_unavailable');
    for (const file of batch) {
      const name = file?.filename;
      if (!validPath(name) || (file.previous_filename !== undefined && !validPath(file.previous_filename))
        || names.has(name) || !validCandidatePatch(file)) fail(82,'changes_unavailable');
      names.add(name);
      files.push({path:name,previousPath:file.previous_filename,patch:file.patch,status:file.status,sha:file.sha,laterPage:page>1});
    }
  }
  files.sort((a,b) => Number(/(^|\/)(test|tests|__tests__|docs)(\/|$)|\.(?:md|test\.[^.]+)$/i.test(a.path))
    - Number(/(^|\/)(test|tests|__tests__|docs)(\/|$)|\.(?:md|test\.[^.]+)$/i.test(b.path)));
  return candidateChanges(files,ledger,binding,missing);
}

const testPath = /(^|\/)(tests?|__tests__)(\/|$)|\.(?:test|spec)\./i;
export const sensitiveSource = /(?:^|[\/._-])(?:env|credentials?|secrets?|tokens?|passwords?|private[-_]?keys?|api[-_]?keys?|pem|key|p12|pfx|ssh|aws|gnupg)(?:$|[\/._-])/i;

function validCandidatePatch(file) {
  const {patch,additions,deletions,changes} = file;
  if (typeof patch !== 'string' || !/\S/u.test(patch) || /[\0\uD800-\uDFFF]/u.test(patch)) return false;
  if (!['additions','deletions','changes'].some(key => Object.hasOwn(file,key))) return true;
  if (![additions,deletions,changes].every(n => Number.isSafeInteger(n) && n >= 0)
    || additions + deletions !== changes) return false;
  let added = 0, removed = 0, start = 0;
  while (start < patch.length) {
    if (patch[start] === '+') added++;
    if (patch[start] === '-') removed++;
    const end = patch.indexOf('\n',start);
    if (end < 0) break;
    start = end + 1;
  }
  return added === additions && removed === deletions;
}

async function readCandidateSource(ledger,binding,file) {
  const path = file.path.split('/').map(encodeURIComponent).join('/');
  const entry = await readContextData(() => ledger.readGitHub(
    `/repos/${binding.repo}/contents/${path}?ref=${binding.head}`));
  if (entry?.type !== 'file' || entry.path !== file.path || entry.sha !== file.sha
    || entry.encoding !== 'base64' || typeof entry.content !== 'string' || !Number.isSafeInteger(entry.size)
    || entry.size < 0 || entry.size > 1024*1024) fail(82,'changes_unavailable');
  const encoded = entry.content.replace(/\r?\n/g,'');
  const bytes = Buffer.from(encoded,'base64');
  if (bytes.length !== entry.size || bytes.toString('base64') !== encoded || bytes.includes(0)
    || createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== file.sha)
    fail(82,'changes_unavailable');
  try { new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
  catch { fail(82,'changes_unavailable'); }
  return bytes;
}

function sourceExcerpt(bytes,patch,limit) {
  const prefix = n => new TextDecoder('utf-8',{ignoreBOM:true}).decode(bytes.subarray(0,n),{stream:true});
  if (bytes.length <= limit || limit < 1024) return prefix(limit);
  const starts = [0];
  for (let i=0;i<bytes.length;i++) if (bytes[i]===10) starts.push(i+1);
  const offsets = [...patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/gm)]
    .map(match=>starts[Number(match[1])-1]).filter(offset=>offset>=limit);
  if (!offsets.length) return prefix(limit);
  const header = prefix(Math.floor(limit/4));
  const marker = '\n/* … */\n';
  const room = limit-Buffer.byteLength(header+marker);
  const end = Math.min(bytes.length,offsets.at(-1)+Math.floor(room/2));
  let start = end-room;
  while ((bytes[start]&0xc0)===0x80) start++;
  return header+marker+new TextDecoder('utf-8',{ignoreBOM:true}).decode(bytes.subarray(start,end),{stream:true});
}

async function candidateChanges(files,ledger,binding,missing) {
  const eligible = files.filter(file => (['added','modified'].includes(file.status)
    || (file.status === 'renamed' && file.sha !== undefined && file.previousPath && !sensitiveSource.test(file.previousPath)))
    && /\.(?:[cm]?js|tsx?)$/i.test(file.path) && !sensitiveSource.test(file.path));
  const terms = [...new Set(missing.join(' ').toLowerCase().match(/[a-z][a-z0-9]{2,}/g))].slice(0,32);
  const ranked = eligible.map(file => {
    const parts = file.path.split('/');
    const words = parts.pop().toLowerCase().replace(/\.[^.]+$/,'').split(/[^a-z0-9]+/);
    const patch = file.patch.slice(0,16384).replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase();
    const tokens = new Set(patch.split(/[^a-z0-9]+/));
    const matches = terms.filter(t=>words.includes(t) || tokens.has(t)).length;
    const fixture = Number(parts.some(part=>/^fixtures?$/i.test(part)));
    const named = terms.filter(t=>words.includes(t)).length;
    return {file,words,depth:parts.length,test:testPath.test(file.path),matches,named,fixture};
  }).sort((a,b) => a.fixture-b.fixture || b.named-a.named || b.matches-a.matches || a.depth-b.depth);
  const priority = new Set();
  for (const test of [false,true]) {
    for (const term of terms) {
      const match = ranked.find(item => item.test===test && !item.fixture && item.words.includes(term));
      if (match) priority.add(match.file);
    }
  }
  const relevant = ranked.filter(item=>!item.fixture && item.matches>1 && !priority.has(item.file));
  const paired = [false,true].map(test=>relevant.find(item=>item.test===test)?.file).filter(Boolean);
  // 只调整已有候选的次序，不以补丁提供的路径发起额外读取。
  const modules = new Map(ranked.filter(item=>!item.test && !item.fixture).map(({file})=>[file.path,file]));
  const imports = new Set();
  const preferred = [...priority];
  // 判据可能没有英文关键词。优先保留测试引用的既有入口，供两版对照。
  const examples = preferred.length ? preferred : ranked.filter(item=>item.test && !item.fixture).map(item=>item.file);
  for (const file of examples) {
    if (!testPath.test(file.path)) continue;
    for (const match of file.patch.slice(0,16384).matchAll(/^\+[ \t]*import[ \t]+[^\n;]{1,512}?\bfrom[ \t]*['"](\.{1,2}\/[-\w./]+)['"]/gm)) {
      const dependency = modules.get(posix.join(posix.dirname(file.path),match[1]));
      if (dependency && !preferred.slice(0,6).includes(dependency)) imports.add(dependency);
    }
  }
  const dependencies = [...imports].sort((a,b)=>Number(a.status==='added')-Number(b.status==='added')).slice(0,2);
  const candidates = [...new Set([...preferred.slice(0,6),...dependencies,...preferred.slice(6),...paired,...relevant.map(item=>item.file),...ranked.map(item=>item.file)])];
  const test = candidates.find(file => testPath.test(file.path));
  if (test && candidates.indexOf(test) > 1) {
    candidates.splice(candidates.indexOf(test),1);
    candidates.splice(1,0,test);
  }
  let sourceBudget = 128*1024, remaining = 256000;
  const sources = new Map();
  for (const file of candidates) {
    if (typeof file.sha !== 'string' || !/^[a-f0-9]{40}$/.test(file.sha)) fail(82,'changes_unavailable');
    if (sources.size >= 8 || !sourceBudget) {
      sources.set(file,{source_truncated:true});
      continue;
    }
    const bytes = await readCandidateSource(ledger,binding,file);
    const slots = Math.min(8,candidates.length)-sources.size;
    const source = sourceExcerpt(bytes,file.patch,Math.min(48*1024,Math.floor(sourceBudget/slots)));
    const used = Buffer.byteLength(source);
    sourceBudget -= used;
    remaining -= used;
    sources.set(file,{source,source_truncated:used < bytes.length});
  }
  // 仅为后续页的文件预留补丁开头，短补丁未使用的份额仍可用于前面的长补丁。
  // 单页也可能耗尽预算。为匹配多个判据词的测试保留最多 32 KiB，优先端到端和集成用例。
  const integration = file => Number(/(?:^|[./_-])(?:integration|e2e)(?:[./_-]|$)/i.test(file.path));
  const tests = ranked.filter(item => item.test && !item.fixture && item.matches > 1)
    .sort((a,b) => b.matches-a.matches || integration(b.file)-integration(a.file));
  const testBudget = Math.min(32768,Math.floor(remaining / 3));
  const share = Math.min(1024,Math.floor((remaining-testBudget) / Math.max(1,files.length-100)));
  const protectedBytes = new Map();
  let available = testBudget;
  for (const {file} of tests) {
    if (!available) break;
    const size = Math.min(Buffer.byteLength(file.patch),16384,available);
    protectedBytes.set(file,size);
    available -= size;
  }
  const reserves = files.map(file => Math.max(protectedBytes.get(file) ?? 0,
    file.laterPage ? Math.min(share,Buffer.byteLength(file.patch)) : 0));
  let reserved = reserves.reduce((sum,size)=>sum+size,0);
  return files.map((file,index) => {
    reserved -= reserves[index];
    const bytes = Buffer.from(file.patch), take = Math.min(bytes.length,16384,remaining-reserved);
    const patch = new TextDecoder().decode(bytes.subarray(0,take),{stream:true});
    const used = Buffer.byteLength(patch);
    remaining -= used;
    return {path:file.path,patch,truncated:used < bytes.length,...sources.get(file)};
  });
}

import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CANVAS_SOURCE, sha256 } from '../../packages/brain/src/lib/canvas-batch-source-policy.js';

const CASES = [
  { name: 'five ordered groups produce 108 distinct combinations and can stop after 102', line: '155', assertions: '4' },
  { name: 'resumes after the last persisted result, and refuses empty groups or an invalid limit', line: '165', assertions: '4' },
];
const REPORT_LIMIT = 64 * 1024;
const invalidReport = () => Object.assign(Error('IMPACT_BUN_ASSERTION_REPORT_INVALID'), {
  code: 'IMPACT_BUN_ASSERTION_REPORT_INVALID',
});

function attributes(fragment) {
  const pattern = /(?:^|\s+)([a-zA-Z_][\w.-]*)="([^"<>]*)"/g;
  const pairs = [...fragment.matchAll(pattern)];
  const result = Object.fromEntries(pairs.map(([, key, value]) => [key, value]));
  if (fragment.replace(pattern, '').trim() || Object.keys(result).length !== pairs.length) throw invalidReport();
  return result;
}

export function validateCanvasBunReport(xml) {
  const document = xml.match(
    /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*<testsuites ([^<>]*)>\s*<testsuite ([^<>]*)>([\s\S]*?)<\/testsuite>\s*<\/testsuites>\s*$/,
  );
  if (!document) throw invalidReport();
  const [, top, suite, body] = document;
  const summary = attributes(top);
  const file = attributes(suite);
  if (summary.name !== 'bun test' || file.name !== CANVAS_SOURCE.assertion_path
    || file.file !== CANVAS_SOURCE.assertion_path || summary.failures !== '0' || file.failures !== '0') {
    throw invalidReport();
  }

  const testcase = /<testcase ([^<>]*?)(?:\s*\/>|>([\s\S]*?)<\/testcase>)/g;
  const rows = [...body.matchAll(testcase)].map(([, attrs, details]) => {
    const row = attributes(attrs);
    const skipped = /^\s*<skipped\s*\/>\s*$/.test(details ?? '');
    if ((details !== undefined && !skipped) || row.file !== file.file || !row.name
      || !/^\d+$/.test(row.assertions) || (skipped && row.assertions !== '0')) {
      throw invalidReport();
    }
    return { ...row, skipped };
  });
  const skipped = rows.filter(row => row.skipped).length;
  const assertions = rows.reduce((sum, row) => sum + Number(row.assertions), 0);
  if (body.replace(testcase, '').trim() || new Set(rows.map(row => row.name)).size !== rows.length
    || [summary, file].some(counts => counts.tests !== String(rows.length)
      || counts.skipped !== String(skipped) || counts.assertions !== String(assertions))
    || !CASES.every(expected => rows.some(row => !row.skipped && row.name === expected.name
      && row.line === expected.line && row.assertions === expected.assertions))) {
    throw invalidReport();
  }
  return { passed: rows.length - skipped, skipped, cases: CASES.map(test => test.name) };
}

async function readReport(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > REPORT_LIMIT) throw invalidReport();
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw invalidReport();
    const content = bytes.subarray(0, bytesRead);
    const report = validateCanvasBunReport(new TextDecoder('utf-8', { fatal: true }).decode(content));
    return { ...report, junit_sha256: sha256(content) };
  } catch (error) {
    return { error: error.code === 'ENOENT' ? 'IMPACT_BUN_ASSERTION_REPORT_MISSING' : 'IMPACT_BUN_ASSERTION_REPORT_INVALID' };
  } finally {
    await file?.close();
  }
}

export async function runCanvasBunAssertion(executable, argv, options) {
  const directory = await mkdtemp(join(tmpdir(), 'canvas-bun-junit-'));
  try {
    const path = join(directory, 'cases.xml');
    const reportArgv = [...argv, '--reporter=junit', `--reporter-outfile=${path}`];
    const execution = spawnSync(executable, reportArgv, options);
    const report = execution.status === 0 && !execution.error ? await readReport(path) : null;
    return { execution, argv: reportArgv, report };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

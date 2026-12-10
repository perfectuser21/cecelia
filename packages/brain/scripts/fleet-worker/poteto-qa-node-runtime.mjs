// This contract is consumed by both the independent author and its pinned, offline case.
export const nodeBehaviorRuntime = Object.freeze({
  snapshot: '/workspace',
  fixture: '/tmp/poteto-qa-case',
  module_base: '/workspace',
  format: 'commonjs',
  network: false,
});

// This program is an argv value inside the new case pin. Only the unprivileged
// container runs it. The parent process stores the original reviewed source bytes.
const loadFromSnapshot = `
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { compileFunction } = require('node:vm');
const filename = path.join(process.cwd(), '[poteto-qa-case].cjs');
const local = Module.createRequire(filename);
const entry = new Module(filename);
entry.filename = filename;
entry.paths = local.resolve.paths('poteto-qa-case');

const missing = new Set(['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_PACKAGE_IMPORT_NOT_DEFINED', 'ERR_DLOPEN_FAILED', 'ERR_UNKNOWN_BUILTIN_MODULE',
  'ERR_REQUIRE_ESM', 'ERR_REQUIRE_ASYNC_MODULE', 'ERR_UNSUPPORTED_DIR_IMPORT', 'ERR_UNKNOWN_FILE_EXTENSION']);
let unavailable = false;
function record(error) {
  if (missing.has(error?.code)) unavailable = true;
  throw error;
}
function checkedRequire(id) {
  try { return local(id); } catch (error) { record(error); }
}
function checkedResolve(...args) {
  try { return local.resolve(...args); } catch (error) { record(error); }
}
Object.assign(checkedRequire, local, {
  main:entry, resolve:Object.assign(checkedResolve, {paths:local.resolve.paths})
});
entry.require = checkedRequire;
// Observe only errors that reach the reviewed fixture. Optional dependencies
// handled inside the product never cross this boundary.
process.on('exit', () => { if (unavailable) process.exitCode = 125; });
let fixture;
try {
  fixture = compileFunction(fs.readFileSync(0,'utf8'), ['exports','require','module','__filename','__dirname'], {
    filename, importModuleDynamically: async (specifier, _script, attributes) => {
      try { return await import(specifier, {with:attributes}); } catch (error) { record(error); }
    },
  });
} catch { process.exit(125); }
fixture.call(entry.exports, entry.exports, checkedRequire, entry, filename, path.dirname(filename));
`;

export function nodeBehaviorArgv() {
  return ['/bin/sh','-c',
    'cd "$1" || exit 125; exec node --no-global-search-paths --experimental-vm-modules --input-type="$2" -e "$3" < "$4"',
    'poteto-qa-node', nodeBehaviorRuntime.module_base, nodeBehaviorRuntime.format, loadFromSnapshot, nodeBehaviorRuntime.fixture];
}

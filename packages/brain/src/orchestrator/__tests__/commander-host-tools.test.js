import {test,expect} from 'vitest';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
// 现有Brain CI自动发现本入口；子套件实际启动Worker、MCP和受控子孙进程。
test('冻结宿主工具的权限、幂等、断连收尾和Worker接线回归',()=>{
 const file=fileURLToPath(new URL('../../../scripts/commander-workflow/__tests__/skill-tools-mcp.node.mjs',import.meta.url));
 expect(()=>execFileSync(process.execPath,['--test',file],{timeout:20000,stdio:'pipe'})).not.toThrow();
},25000);

test('原生主 Codex 启动及子 Agent 读取冻结 Skill 的证据回归', () => {
  const directory = new URL('../../../scripts/commander-workflow/__tests__/', import.meta.url);
  const files = ['codex-workflow-parent.node.mjs', 'native-workflow-delegation-evidence.node.mjs', 'workflow-scoped-tool-authority.node.mjs']
    .map(file => fileURLToPath(new URL(file, directory)));
  expect(() => execFileSync(process.execPath, ['--test', ...files], { timeout: 20000, stdio: 'pipe' })).not.toThrow();
}, 25000);

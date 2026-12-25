import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as source from '../../orchestrator/remote-exact-commit-blob-resolver.js';

const sha = 'a'.repeat(40);
const content = Buffer.from('name: PR closure\non: [check_suite, pull_request_review]\n');
const blob = createHash('sha1').update('blob ' + content.length + '\0').update(content).digest('hex');
const path = '.github/workflows/closure.yml';
const origin = { source_repo: 'perfectuser21/ci-templates', repo: 'ci-templates', base_sha: sha,
  base_ref: 'refs/heads/main', source_revision: '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7',
  original_input: '修复 CI 通过后 PR 跟进', change_kind: 'bugfix' };
const db = { query: async () => ({rows:[{node_key:'ci',attributes:{path_prefixes:['.github/']}}]}) };
const deps = { readTree: async () => [{path, type:'blob', mode:'100644', sha:blob, size:content.length}],
  readBlob:async()=>content, readMethod:async()=>['固定方法','固定调查','固定 sharpen','固定 unslop'] };
describe('正式调查仅消费原提交的已核对材料', () => {
  it('列出冻结树并读取已核对的 Git blob 与地图归属', async () => {
    expect(typeof source.defaultExactCommitTreeReader).toBe('function');
    const { collectInvestigationMaterials } = await import('../coding-investigation-materials.js');
    const materials = await collectInvestigationMaterials(db,origin,deps);
    expect(materials.files).toEqual([{path,blob_sha:blob,scope:'ci',content:content.toString()}]);
  });
  it('拒绝内容被替换的 blob', async () => {
    const { collectInvestigationMaterials } = await import('../coding-investigation-materials.js');
    await expect(collectInvestigationMaterials(db,origin,{...deps,readBlob:async()=>Buffer.from('changed')}))
      .rejects.toThrow('coding_investigation_blob_mismatch');
  });
});

describe('隔离编码调查所用的固定原稿', () => {
  it('无工具调查获得固定原稿和原话，由 Poteto Mode 选择方法', async () => {
    const { createInvestigationLaunch } = await import('../coding-investigation-native.js');
    const { collectInvestigationMaterials } = await import('../coding-investigation-materials.js');
    const { request, investigation } = await createInvestigationLaunch(db,{id:'readonly'},origin,{
      collectMaterials:(pool,input)=>collectInvestigationMaterials(pool,input,deps),
    });
    const [instructions,data] = request.prompt.split('\n\n');
    const materials = JSON.parse(data);
    expect(materials.method.map(m=>m.content)).toEqual(await deps.readMethod());
    expect(investigation.method.slice(2)).toEqual([
      {path:'pstack/skills/sharpen/SKILL.md',blob_sha:'2a03402b704012a626e9351b4db9c05cfd3afd20'},
      {path:'pstack/skills/unslop/SKILL.md',blob_sha:'583fe48499c8f8f71bd2deef4228d1f0129c03c7'},
    ]);
    expect(instructions).toContain('Poteto Mode');
    expect(instructions).not.toMatch(/sharpen|unslop|按固定 Poteto Mode 与 Investigation|后续要做的实验|向用户提问/i);
    expect(instructions).toContain('只读');
    expect(request.access).toBe('coding-investigation-read-only/v1');
    expect(materials.original_input).toBe(origin.original_input);
    expect(investigation.files).toEqual([{path,blob_sha:blob,scope:'ci'}]);
    expect(request.skill_ids).toEqual([]);
  });

  it('原稿缺失时拒绝启动，评审仍只请求原先两份文件', async () => {
    const { collectInvestigationMaterials, readMethod } = await import('../coding-investigation-materials.js');
    const unavailable = vi.spyOn(globalThis,'fetch').mockResolvedValue({ok:false});
    try {
      await expect(readMethod(origin.source_revision)).rejects.toThrow('coding_investigation_method_unavailable');
      expect(unavailable).toHaveBeenCalledTimes(2);
      unavailable.mockClear();
      await expect(collectInvestigationMaterials(db,origin,{...deps,readMethod:undefined}))
        .rejects.toThrow('coding_investigation_method_unavailable');
      expect(unavailable.mock.calls.map(([url])=>url)).toEqual(
        ['poteto-mode/SKILL.md','poteto-mode/playbooks/investigation.md','sharpen/SKILL.md','unslop/SKILL.md']
          .map(file=>'https://raw.githubusercontent.com/cursor/plugins/'+origin.source_revision+'/pstack/skills/'+file));
    } finally {
      unavailable.mockRestore();
    }
  });
});

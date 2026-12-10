import { describe, expect, it } from 'vitest';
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
  readBlob:async()=>content, readMethod:async()=>['固定方法','固定调查'] };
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

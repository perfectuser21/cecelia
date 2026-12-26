import { describe, expect, it } from 'vitest';
import { projectCodingGoalAdmission } from '../project-coding-goal-admission.js';

const project = { id: '00000000-0000-4000-8000-000000000001', name: '项目' };
const fact = {
  scope_key: 'director',
  repo: 'cecelia',
  source_repo: 'perfectuser21/cecelia',
  aliases: ['perfectuser21/cecelia'],
};

describe('项目 coding 开发目标准入摘要', () => {
  it('复用 Work Router 对现役 Brain→codex_dev 路径的准入判定', () => {
    expect(projectCodingGoalAdmission({ ...project, repo_path: 'https://github.com/perfectuser21/cecelia.git' }, [fact])).toEqual({
      allowed: true,
      blockers: [],
      pathway: 'brain_codex_dev_pstack',
      workflow_directory: 'separate',
    });
  });

  it.each([
    [{ ...project }, [fact], 'repository_missing'],
    [{ ...project, repo_path: 'perfectuser21/unknown' }, [fact], 'repository_not_registered'],
    [{ ...project, repo_path: 'perfectuser21/private' }, [{ ...fact, repo: 'private', source_repo: 'perfectuser21/private', aliases: ['perfectuser21/private'] }], 'repository_not_admitted'],
  ])('拒绝时只返回稳定阻因，不返回仓库或路由配置', (input, facts, blocker) => {
    const admission = projectCodingGoalAdmission(input, facts);
    expect(admission).toEqual({
      allowed: false,
      blockers: [blocker],
      pathway: 'brain_codex_dev_pstack',
      workflow_directory: 'separate',
    });
    expect(JSON.stringify(admission)).not.toMatch(/perfectuser21|execution_profile|credential|scope_key/);
  });
});

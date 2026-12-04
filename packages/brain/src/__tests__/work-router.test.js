import { describe, expect, it } from 'vitest';
import { CHANGE_KINDS, normalizeWorkRequest, routeWork, selectPipeline } from '../work-router.js';

describe('unified work router', () => {
  it('maps all four change kinds forward', () => {
    expect(CHANGE_KINDS).toEqual(['new_capability', 'capability_change', 'bugfix', 'parameter_only']);
    for (const change_kind of CHANGE_KINDS) {
      // 用户请求交普通Agent，有头开发记账使用通用dev类型。
      expect(selectPipeline({ work_kind: 'coding_mutation', change_kind })).toMatchObject({
        pipeline: 'agent_development', canonical_task_type: 'codex_dev', change_kind,
      });
      expect(selectPipeline({ work_kind: 'coding_mutation', change_kind, headed: true })).toMatchObject({
        pipeline: 'headed_development', canonical_task_type: 'dev', orchestrator: 'headed-session', change_kind,
      });
    }
  });
  it('requires change_kind and strict normalized enums', () => {
    expect(() => selectPipeline({ work_kind: 'coding_mutation', gear: 'hotfix' })).toThrow('change_kind_required');
    expect(() => normalizeWorkRequest({ source: 'evil', source_id: '1', title: 'x', mutation_intent: 'write' })).toThrow('invalid_source');
  });

  it('rejects equal-rank cross-profile overrides at the canonical router', () => {
    expect(() => selectPipeline({
      work_kind: 'coding_mutation',
      change_kind: 'bugfix',
      execution_profile_override_request: 'parameter-only-v1',
    })).toThrow('execution_profile_downgrade_forbidden');
    expect(() => selectPipeline({
      work_kind: 'coding_mutation',
      change_kind: 'parameter_only',
      execution_profile_override_request: 'hotfix-v1',
    })).toThrow('execution_profile_downgrade_forbidden');
  });

  it('returns a deterministic complete decision and never infers a repo', () => {
    const request = {
      source: 'api', source_id: 'request-1', title: 'fix', mutation_intent: 'write',
      declared_change_kind: 'bugfix', repo_hint: 'https://github.com/perfectuser21/cecelia.git',
      execution_profile_override_request: 'new-capability-v1',
      branch: 'cp-fix', base_sha: 'a'.repeat(40),
      decided_at: '2026-08-13T00:00:00.000Z',
    };
    const first = routeWork(request, [{ repo: 'perfectuser21/cecelia', path: '/workspace' }]);
    const second = routeWork(request, [{ repo: 'perfectuser21/cecelia', path: '/workspace' }]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      repo: 'perfectuser21/cecelia',
      execution_profile_override: 'new-capability-v1',
      evidence: { branch: 'cp-fix', base_sha: 'a'.repeat(40) },
    });
    expect(first.decided_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('resolves GitHub aliases only through Map repository facts', () => {
    const request = {
      source: 'api', source_id: 'request-alias', title: 'fix', mutation_intent: 'write',
      declared_change_kind: 'bugfix', repo_hint: 'perfectuser21/cecelia',
      decided_at: '2026-08-13T00:00:00.000Z',
    };
    expect(() => routeWork(request, [])).toThrow('repo_unknown');
    expect(routeWork(request, [{
      repo: 'cecelia',
      scope_key: 'cecelia',
      aliases: ['perfectuser21/cecelia'],
    }])).toMatchObject({ repo: 'cecelia' });
  });

  it('admits only the explicit ordinary Toonflow scope to agent development', () => {
    const repo = 'perfectuser21/zenithjoy-toonflow';
    const facts = [{ repo: 'zenithjoy-toonflow', scope_key: 'zenithjoy-toonflow', aliases: [repo] }];
    const request = { source: 'api', source_id: 'toonflow-ordinary', title: '修复画布操作',
      mutation_intent: 'write', declared_change_kind: 'bugfix', repo_hint: repo };
    expect(routeWork({ ...request, map_scope_hint: ['toonflow_managed_coding'] }, facts)).toMatchObject({
      repo: 'zenithjoy-toonflow', pipeline: 'agent_development', canonical_task_type: 'codex_dev',
    });
    for (const scope of [['batch_mashup'], ['toonflow_coding_bootstrap'], ['toonflow_managed_coding', 'batch_mashup']]) {
      expect(() => routeWork({ ...request, map_scope_hint: scope }, facts)).toThrow('agent_repo_unsupported');
    }
  });

  it('keeps registered non-coding entry types inside their selected pipeline', () => {
    expect(selectPipeline({
      work_kind: 'operations',
      requested_task_type: 'data',
    })).toMatchObject({
      pipeline: 'operations',
      canonical_task_type: 'data',
      orchestrator: 'operations',
    });
    expect(selectPipeline({
      work_kind: 'coding_review',
      requested_task_type: 'ci_patrol',
    })).toMatchObject({ pipeline: 'code_review', canonical_task_type: 'ci_patrol' });
  });

  it('classifies explicit operations without weakening coding mutation routing', () => {
    expect(routeWork({
      source: 'scheduler', source_id: 'ops-1', title: 'collect metrics',
      mutation_intent: 'none', declared_domain: 'operations',
      requested_task_type: 'data',
      decided_at: '2026-08-13T00:00:00.000Z',
    })).toMatchObject({ work_kind: 'operations', canonical_task_type: 'data' });
    expect(routeWork({
      source: 'scheduler', source_id: 'code-1', title: 'repair scraper',
      mutation_intent: 'write', declared_domain: 'operations',
      requested_task_type: 'data', declared_change_kind: 'bugfix',
      repo_hint: 'cecelia', map_scope_hint: ['F4'],
      decided_at: '2026-08-13T00:00:00.000Z',
    }, [{ repo: 'cecelia' }])).toMatchObject({
      work_kind: 'coding_mutation', canonical_task_type: 'codex_dev',
    });
  });
});

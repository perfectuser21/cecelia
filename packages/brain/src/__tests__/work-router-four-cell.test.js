import { describe, it, expect } from 'vitest';
import {
  classifyArtifactKind,
  classifyAnswerKnown,
  selectPipeline,
  routeWork,
} from '../work-router.js';

const base = {
  declared_change_kind: 'capability_change',
  source: 'api',
  source_id: 'test-1',
  title: 't',
  mutation_intent: 'none',
  change_kind: 'capability_change',
  repo_hint: 'cecelia',
};
const FACTS = [{ repo: 'cecelia', path: null, aliases: [] }];

describe('classifyArtifactKind(轴1)', () => {
  it('显式声明优先且校验:非法值抛 invalid_artifact_kind', () => {
    expect(classifyArtifactKind({ ...base, artifact_kind: 'execution' })).toBe('execution');
    expect(classifyArtifactKind({ ...base, artifact_kind: 'code' })).toBe('code');
    expect(() => classifyArtifactKind({ ...base, artifact_kind: 'bogus' })).toThrow('invalid_artifact_kind');
  });
  it('租户/设备/画布标记 → execution', () => {
    expect(classifyArtifactKind({ ...base, payload: { tenant_id: 'jino' } })).toBe('execution');
    expect(classifyArtifactKind({ ...base, payload: { device_id: 'MAA-AN00' } })).toBe('execution');
    expect(classifyArtifactKind({ ...base, payload: { canvas: 'AwrSocialLeadgenV4' } })).toBe('execution');
    expect(classifyArtifactKind({ ...base, payload: { workflow: 'leadgen' } })).toBe('execution');
  });
  it('repo/分支标记(无执行标记)→ code;默认 code', () => {
    expect(classifyArtifactKind({ ...base, payload: { base_repo: 'https://github.com/x/y' } })).toBe('code');
    expect(classifyArtifactKind({ ...base, payload: {} })).toBe('code');
  });
  it('显式 > 标记:payload 有 tenant 但显式 code → code', () => {
    expect(classifyArtifactKind({ ...base, artifact_kind: 'code', payload: { tenant_id: 'j' } })).toBe('code');
  });
});

describe('classifyAnswerKnown(轴2)', () => {
  it('显式布尔优先', () => {
    expect(classifyAnswerKnown({ ...base, answer_known: false })).toBe(false);
    expect(classifyAnswerKnown({ ...base, answer_known: true })).toBe(true);
  });
  it('bugfix/param 类默认 known(答案已诊断)', () => {
    expect(classifyAnswerKnown({ ...base, change_kind: 'bugfix' })).toBe(true);
  });
  it('描述含探索词(探索/调研/spike/先跑/不知道)→ false', () => {
    for (const d of ['先探索一下方案', '调研可行性', 'spike: try approach', '先跑一遍看看', '还不知道怎么做']) {
      expect(classifyAnswerKnown({ ...base, description: d })).toBe(false);
    }
  });
  it('默认 true(常规明确工作)', () => {
    expect(classifyAnswerKnown({ ...base, description: '加一个字段' })).toBe(true);
  });
});

describe('P-Stack 编程路由', () => {
  it.each(['write', 'unknown'])('业务上下文不能改变 %s 的开发入口', mutation_intent => {
    for (const context of [
      { artifact_kind: 'execution' },
      { payload: { tenant_id: 'jino' } },
      { device_id: 'test-device' },
      { payload: { canvas: 'demo' } },
      { workflow: 'leadgen' },
    ]) {
      const request = { ...base, mutation_intent, ...context };
      expect(routeWork(request, FACTS)).toMatchObject({
        work_kind: 'coding_mutation', artifact_kind: 'code', repo: 'cecelia',
        pipeline: 'agent_development', canonical_task_type: 'codex_dev', orchestrator: 'codex-bridge',
      });
      expect(routeWork({ ...request, metadata: { headed_manual: true } }, FACTS)).toMatchObject({
        artifact_kind: 'code', repo: 'cecelia', impact_contract_required: true,
        pipeline: 'headed_development', canonical_task_type: 'dev', orchestrator: 'headed-session',
      });
    }
  });

  it('直接选择编程管线时也保留探索标记并要求变更类型', () => {
    const request = { work_kind: 'coding_mutation', artifact_kind: 'execution', answer_known: false };
    expect(() => selectPipeline(request)).toThrow('change_kind_required');
    expect(selectPipeline({ ...request, change_kind: 'bugfix' })).toMatchObject({
      canonical_task_type: 'codex_dev', artifact_kind: 'code', answer_known: false,
    });
  });

  it('声明执行仍需校验仓库、变更类型和交付物枚举', () => {
    const request = { ...base, mutation_intent: 'write', artifact_kind: 'execution' };
    expect(() => routeWork(request, [])).toThrow('repo_unknown');
    expect(() => routeWork({ ...request, declared_change_kind: null }, FACTS)).toThrow('change_kind_required');
    expect(() => routeWork({ ...request, artifact_kind: 'other' }, FACTS)).toThrow('invalid_artifact_kind');
  });

  it('执行已有工作流不需要代码仓库', () => {
    const request = { ...base, declared_domain: 'operations', requested_task_type: 'workflow_dispatch',
      artifact_kind: 'execution', repo_hint: null, declared_change_kind: null };
    expect(routeWork(request, [])).toMatchObject({
      work_kind: 'operations', pipeline: 'operations', canonical_task_type: 'workflow_dispatch',
      artifact_kind: 'execution', repo: null, impact_contract_required: false,
    });
  });
});

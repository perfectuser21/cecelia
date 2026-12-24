import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveCanonicalRoutingEvidence } from '../work-routing-store.js';
import * as fixtures from './fixtures/task-intake-db.js';

const repository = fileURLToPath(new URL('../../../..', import.meta.url));
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

describe('交办Git证据夹具', () => {
  it.each(['缺少 origin/main', 'detached HEAD 且没有任何 ref'])('%s：独立Git事实提供真实HEAD且不改源refs', async (layout) => {
    const directory = mkdtempSync(join(tmpdir(), 'intake-source-without-main-'));
    const source = join(directory, 'source');
    let fixture;
    try {
      git(repository, ['clone', '--depth', '1', '--no-checkout', pathToFileURL(repository).href, source]);
      expect(git(source, ['rev-parse', '--is-shallow-repository'])).toBe('true');
      git(source, ['update-ref', '-d', 'refs/remotes/origin/main']);
      const head = git(source, ['rev-parse', 'HEAD']);
      if (layout === 'detached HEAD 且没有任何 ref') {
        git(source, ['update-ref', '--no-deref', 'HEAD', head]);
        const refs = git(source, ['for-each-ref', '--format=%(refname)']).split('\n').filter(Boolean);
        for (const ref of refs) git(source, ['update-ref', '-d', ref]);
        expect(git(source, ['for-each-ref', '--format=%(refname)'])).toBe('');
      }
      const originalRefs = git(source, ['for-each-ref', '--format=%(objectname) %(refname)']);
      const request = { source: 'api', source_id: 'fixture', repo: 'intake-test-repo' };
      await expect(resolveCanonicalRoutingEvidence(request, [{ repo: request.repo, path: source }]))
        .rejects.toMatchObject({ code: 'routing_evidence_unavailable' });

      expect(fixtures.createIntakeRepositoryFixture, '验真需自带独立真实Git证据').toBeTypeOf('function');
      fixture = await fixtures.createIntakeRepositoryFixture(source);
      expect(fixture.path).not.toBe(source);
      expect(await resolveCanonicalRoutingEvidence(request, [{ repo: request.repo, path: fixture.path }]))
        .toMatchObject({ base_sha: head });
      expect(git(source, ['for-each-ref', '--format=%(objectname) %(refname)'])).toBe(originalRefs);
      await fixture.close();
      expect(existsSync(fixture.path)).toBe(false);
    } finally {
      await fixture?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('自动开发分支与提交保护', () => {
  const request = { source: 'child', source_id: 'fixture', base_sha: 'a'.repeat(40) };

  it.each(['cecelia', 'ci-templates', 'zenithjoy-workspace', 'perfectuser21/zenithjoy-workspace',
    'other/zenithjoy-workspace', 'zenithjoy-toonflow'])('%s 缺省名兼容 Workspace L1，显式分支不改名', async repo => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-16T01:02:00+08:00'));
      for (const source of ['inbox', 'conversation', 'api', 'thalamus', 'discovery', 'scheduler', 'child']) {
        const suffix = createHash('sha256').update(source + ':fixture').digest('hex').slice(0, 8);
        const result = await resolveCanonicalRoutingEvidence({ ...request, repo, source }, []);
        expect(result).toEqual({branch: 'cp-12151702-route-' + suffix, base_sha: request.base_sha});
      }
      const a = await resolveCanonicalRoutingEvidence({ ...request, repo }, []);
      const b = await resolveCanonicalRoutingEvidence({ ...request, repo, source_id: 'other' }, []);
      expect(a.branch).not.toBe(b.branch);
      for (const branch of ['cp-12040930-provided', 'cp-route-child-5dfc1707']) {
        const explicit = await resolveCanonicalRoutingEvidence({ ...request, repo, branch }, []);
        expect(explicit.branch).toBe(branch);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('新仓生成的分支无需会话即可通过真实 pre-commit，main 仍受保护', async () => {
    const { branch } = await resolveCanonicalRoutingEvidence({ ...request, repo: 'ci-templates' }, []);
    const cwd = mkdtempSync(join(tmpdir(), 'intake-precommit-'));
    try {
      const env = { ...process.env, HOME: cwd, GIT_CONFIG_GLOBAL: join(cwd, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
      execFileSync('git', ['init', '--template=', '-b', branch], { cwd, env });
      const check = () => spawnSync('git', ['-c', 'core.hooksPath=' + join(repository, 'scripts/dev/hooks'),
        'hook', 'run', 'pre-commit'], {cwd, env, encoding:'utf8'});
      expect(check().status).toBe(0);
      writeFileSync(join(cwd, '.dev-mode.' + branch), 'branch: ' + branch);
      expect(check().status).toBe(0);
      execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd, env });
      const blocked = check();
      expect(blocked.status).toBe(1);
      expect(blocked.stderr).toContain('PRE-COMMIT');
    } finally {
      rmSync(cwd, {recursive:true, force:true});
    }
  });
});

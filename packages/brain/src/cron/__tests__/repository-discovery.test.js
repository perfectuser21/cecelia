import { describe, expect, it, vi } from 'vitest';
import { reconcileOwnedRepositories } from '../repository-discovery.js';

const owner = 'perfectuser21';
function repository(name, id, overrides = {}) {
  return { id, name, full_name: owner + '/' + name, owner: { login: owner }, archived: false, ...overrides };
}

function fixture(pages, facts = []) {
  const requests = [];
  const writes = [];
  const options = {
    getToken: async () => 'test-token',
    fetchFn: async (url, options) => {
      const parsed = new URL(url);
      expect(parsed.origin).toBe('https://api.github.com');
      expect(options.headers.Authorization).toBe('Bearer test-token');
      requests.push(parsed);
      if (parsed.pathname === '/user') return Response.json({ login: owner });
      expect(parsed.searchParams.get('affiliation')).toBe('owner');
      return Response.json(pages[Number(parsed.searchParams.get('page')) - 1] || []);
    },
    readFacts: async () => facts,
    register: async (_pool, input) => {
      writes.push(input);
      facts.push({ repo: input.repo, scope_key: input.scope_key, aliases: [input.adapter_config.source_repo] });
      return { created: true };
    },
  };
  return { options, requests, writes };
}

describe('GitHub 仓库身份发现', () => {
  it('真实 owner 的新仓仅登记物理身份，保留既有映射并支持重复运行', async () => {
    const existing = { repo: 'cecelia', aliases: ['perfectuser21/cecelia'], scope_key: 'cecelia' };
    const items = [repository('cecelia', 1), repository('new-repo', 2, { fork: true }),
      repository('archived-repo', 3, { archived: true }), repository('other', 4, { owner: { login: 'other' } })];
    const { options, writes } = fixture([items], [existing]);
    expect(await reconcileOwnedRepositories({}, options)).toMatchObject({ created: 1 });
    expect(writes).toEqual([{ repo: 'new-repo', scope_key: 'new-repo',
      adapter_key: 'legacy-ledger-v1', adapter_config: { source_repo: owner + '/new-repo' } }]);
    expect(await reconcileOwnedRepositories({}, options)).toMatchObject({ created: 0 });
    expect(writes).toHaveLength(1);
  });

  it('分页读取，独立为不适合直接做 scope 的仓名和已有异源 scope 产生身份', async () => {
    const archived = Array.from({length: 100}, (_, i) => repository('old-' + i, i + 1, {archived: true}));
    const f = fixture([archived, [repository('.github', 110), repository('123-test', 111), repository('new', 112)]],
      [{repo: 'some-map', scope_key: 'new', aliases: []}]);
    expect(await reconcileOwnedRepositories({}, f.options)).toMatchObject({ created: 3 });
    for (const row of f.writes) expect(row.scope_key).toMatch(/^[a-z][a-z0-9-]+$/u);
    expect(new Set(f.writes.map(row => row.scope_key)).size).toBe(3);
    expect(f.writes[2].scope_key).not.toBe('new');
    expect(f.requests.filter(request => request.pathname === '/user/repos')).toHaveLength(2);
  });

  it('拒绝仅短名吻合的异源绑定，并继续发现其他新仓', async () => {
    const f = fixture([[repository('same', 8), repository('good', 9)]],
      [{repo: 'same', scope_key: 'same', aliases: ['somebody/same']}]);
    await expect(reconcileOwnedRepositories({}, f.options)).rejects.toThrow(/ambiguous_identity/);
    expect(f.writes.map(input => input.repo)).toEqual(['good']);
  });

  it('凭据主体错或分页读取失败时拒绝登记', async () => {
    const f = fixture([]);
    const wrongOwner = async () => Response.json({ login: 'different' });
    await expect(reconcileOwnedRepositories({}, {...f.options, fetchFn: wrongOwner})).rejects.toThrow(/owner/);
    const failPage = vi.fn().mockResolvedValueOnce(Response.json({login: owner}))
      .mockResolvedValueOnce(new Response(null, {status: 403}));
    await expect(reconcileOwnedRepositories({}, {...f.options, fetchFn: failPage})).rejects.toThrow(/403/);
    expect(f.writes).toEqual([]);
  });
});

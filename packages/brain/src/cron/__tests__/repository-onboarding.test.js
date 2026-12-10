import { describe, expect, it, vi } from 'vitest';
import { reconcileOwnedRepositories } from '../repository-discovery.js';

const owner = 'perfectuser21';
const source = owner + '/new-repo';
const repository = (name, id) => ({ id, name, full_name: owner + '/' + name, owner: {login: owner}, archived: false });

describe('新仓登记接力至现行只读调查', () => {
  it('新登记或上次派单后中断，重巡完整真实身份；跳过外部仓、归档与冲突仓', async () => {
    const facts = [{repo: 'unclear', aliases: ['other/unclear'], scope_key: 'unclear'}];
    const index = [repository('new-repo', 11), {...repository('old', 12), archived: true},
      {...repository('outside', 13), owner: {login: 'other'}}, repository('unclear', 14)];
    const followUp = vi.fn().mockRejectedValueOnce(Error('admission_unavailable')).mockResolvedValueOnce(1);
    const options = {fetchFn: async url => Response.json(new URL(url).pathname === '/user' ? {login:owner} : index),
      getToken: async () => 'fixture', readFacts: async () => facts, followUp,
      register: async (_db, input) => {
        facts.push({scope_key: input.scope_key, repo: input.repo, aliases: [input.adapter_config.source_repo]});
        return {created:true};
      }};
    await expect(reconcileOwnedRepositories({},options)).rejects.toThrow();
    await expect(reconcileOwnedRepositories({},options)).rejects.toThrow('ambiguous_identity');
    expect(followUp).toHaveBeenCalledTimes(2);
    expect(followUp.mock.calls[0][1]).toEqual([{id:11,source,scope:'new-repo'}]);
    expect(followUp.mock.calls[1][1]).toEqual(followUp.mock.calls[0][1]);
  });
});

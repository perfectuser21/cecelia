import { createRoutedTask } from '../work-routing-store.js';

function researchRequest({id, source, scope}) {
  return {
    source: 'discovery',
    source_id: 'github-repository-onboarding:' + id,
    title: '核对 ' + source + ' 的 P-Stack 接入条件',
    description: [
      '通过团队 /dev 的固定原稿读取器运行 --mode 和 --skill figure-it-out。先记来源版本、调查意图和可验证的验收条件。',
      '从 GitHub 仓库 ID ' + id + ' 和完整仓名 ' + source + ' 核对所有者与真实默认分支，固定 commit。记录实际 CI、保护规则、源码路径及文件证据。',
      '对照 Brain 范围 ' + scope + ' 与已有产品地图，依据固定源码提出地图草案并列出证据不足的项。核对这一个仓的已批准执行政策。',
      '把可读回的证据、地图草案和 CI 结论交回原单。按原接力机制，用 handoff.next_steps 交给已有地图登记或已获单仓授权的执行入口；产品取舍或缺授权列为 decision。',
    ].join('\n'),
    requested_task_type: 'research',
    declared_domain: 'research',
    mutation_intent: 'read_only',
    metadata: { repository_onboarding: {github_id: id, source_repo: source, scope_key: scope} },
  };
}

// 对已登记的身份也查地图：若上轮在登记与建单之间中断，本轮仍可补单。
export async function queueRepositoryOnboarding(pool, repositories, route = createRoutedTask) {
  if (!repositories.length) return 0;
  const scopes = repositories.map(repo => repo.scope);
  const active = await pool.query(
    `SELECT DISTINCT run.scope_key FROM map_projection_runs run
     JOIN map_projection_nodes node ON node.run_id = run.id
     WHERE run.status = 'active' AND run.scope_key = ANY($1::text[])
       AND node.node_type IN ('value_stream','capability','crosscut','prerequisite','backbone','feature')`,
    [scopes],
  );
  const mapped = new Set(active.rows.map(row => row.scope_key));
  let queued = 0;
  const failures = [];
  for (const repo of repositories) {
    if (mapped.has(repo.scope)) continue;
    try {
      const receipt = await route(pool, researchRequest(repo));
      if (!receipt.deduplicated) queued++;
    } catch (error) {
      failures.push(repo.source + ' ' + (error.code || 'routing_failed'));
    }
  }
  if (failures.length) throw Error('repository_onboarding_failed: ' + failures.join(', '));
  return queued;
}

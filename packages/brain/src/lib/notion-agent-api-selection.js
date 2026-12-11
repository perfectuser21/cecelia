import path from 'node:path';
import { createAgentSkillBundleReader } from './agent-skill-bundle.js';

// Agent 任务来源页在接单时核验并随运行冻结；不能仅凭可变 payload 关联页面。
export function taskRunProjectionPageId(row, tasksDb, englishTasksDb) {
  const pageKey = value => typeof value === 'string'
    && /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(value)
    ? value.replaceAll('-', '').toLowerCase() : null;
  if (!tasksDb) return null;
  const stored = row.task_page_id;
  if (row.context?.source !== 'agents-api-skill') return stored;
  const frozen = row.context?.agent_api_skill;
  const page = pageKey(frozen?.notion_page_id);
  if (!page || !pageKey(englishTasksDb) || pageKey(tasksDb) !== pageKey(englishTasksDb)) return null;
  const payload = row.task_payload;
  if (frozen.task_id !== row.task_id || typeof frozen.tenant_id !== 'string' || !frozen.tenant_id.trim()
    || row.task_tenant_id !== frozen.tenant_id || payload?.tenant_id !== frozen.tenant_id
    || payload?.execution_mode !== 'agents-api-skill' || pageKey(payload?.notion_page_id) !== page) return null;
  if (stored && pageKey(stored) !== page) return null;
  return stored || frozen.notion_page_id;
}

export function validAgentBundleRoot(value) {
  const root = typeof value === 'string' ? value.trim() : '';
  return Boolean(root && path.isAbsolute(root) && path.resolve(root) === root);
}

const PREFIX = /\[agent-api-skill\b/gi;
const MARKER = /^\[agent-api-skill:([a-z0-9]+(?:-[a-z0-9]+)*)\]$/;

export async function agentApiSelection(db, description, hasOtherSelection) {
  const starts = [...description.matchAll(PREFIX)];
  if (!starts.length) return null;
  if (starts.length !== 1 || hasOtherSelection) return { reason: '每页只能选择一个执行方式和一个 Skill' };
  const fragment = description.slice(starts[0].index).match(/^\[[^\]]*\]/)?.[0];
  const name = fragment?.match(MARKER)?.[1];
  if (!name || name.length > 64) return { reason: 'Skill 标记无效，请填写已登记的名称' };
  return { name };
}

export async function resolveAgentApiSkill(db, name, root, readBundle) {
  const { rows } = await db.query('SELECT name, metadata FROM skill_registry WHERE name=$1 AND status=$2 LIMIT 2', [name, 'active']);
  if (rows.length !== 1) return { reason: 'Skill 未登记、未启用或登记不唯一' };
  const metadata = rows[0].metadata?.agent_api;
  if (!/^[a-f0-9]{40}$/.test(metadata?.source_commit ?? '') || !/^[a-f0-9]{64}$/.test(metadata?.bundle_sha256 ?? '')) {
    return { reason: 'Skill 缺少完整的版本或包摘要' };
  }
  try {
    await (readBundle ?? createAgentSkillBundleReader(root))({ name, status: 'active', metadata: { agent_api: metadata } });
  } catch { return { reason: 'Skill 包不可用或校验失败' }; }
  return { skill: { name, source_commit: metadata.source_commit, bundle_sha256: metadata.bundle_sha256 } };
}

// Reject unsupported blocks: the shared display reader silently drops them.
export async function readAgentTaskBody(pageId, request) {
  const types = new Set(['paragraph','heading_1','heading_2','heading_3','bulleted_list_item','numbered_list_item','to_do','quote','callout','code','toggle']);
  const seen = new Set(), lines = [];
  let size = 0;
  async function read(id, depth) {
    if (seen.has(id) || depth > 3) throw Error('agent_task_body_incomplete');
    seen.add(id);
    const cursors = new Set(); let cursor = '';
    do {
      const response = await request(`/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (!response || !Array.isArray(response.results) || typeof response.has_more !== 'boolean') throw Error('agent_task_body_incomplete');
      for (const block of response.results) {
        if (!block || !types.has(block.type) || !Array.isArray(block[block.type]?.rich_text)) throw Error('agent_task_body_incomplete');
        const text = block[block.type].rich_text.map(t => {
          if (typeof t.plain_text !== 'string') throw Error('agent_task_body_incomplete');
          return t.plain_text;
        }).join('');
        if (text.trim()) { lines.push(text); size += text.length + 1; }
        if (size > 20000) throw Error('agent_task_body_incomplete');
        if (block.has_children) { if (!block.id) throw Error('agent_task_body_incomplete'); await read(block.id, depth + 1); }
      }
      cursor = response.has_more ? response.next_cursor : '';
      if (response.has_more && (typeof cursor !== 'string' || !cursor || cursors.has(cursor))) throw Error('agent_task_body_incomplete');
      if (cursor) cursors.add(cursor);
    } while (cursor);
  }
  await read(pageId, 0);
  return lines.join('\n');
}

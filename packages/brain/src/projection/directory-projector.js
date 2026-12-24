/** 独立目录血管：先校验全部schema，后投影；固定身份和读回成功才落成功收据。 */
import { notionReq as defaultNotionReq, getToken } from '../recurring-notion-sync.js';
import { propsDigest } from '../lib/notion-projection-engine.js';
import { ensureDirectorySchemas } from './directory-schema.js';
import { loadDirectorySource, buildDirectoryRows } from './directory-source.js';
import { syncActivityBodies } from './activity-body.js';
import { syncWorkflowBodies } from './workflow-body.js';
import { resolveDbId } from '../lib/notion-projection-engine.js';
import { backfillWorkflowRunIdentity } from '../lib/task-run.js';

export const DIRECTORY_LOCK = 613006;
export const DIRECTORY_TARGET = 'notion-directory';
const compact = id => String(id || '').replaceAll('-', '').toLowerCase();
const text = p => (p?.rich_text || p?.title || []).map(t => t.plain_text ?? t.text?.content ?? '').join('');
function assertPage(page, dbId, id, allowBlank) {
  if (!page?.id || page.archived || page.in_trash || compact(page.parent?.database_id) !== compact(dbId)) throw new Error('目录页身份或数据库不符');
  const actual = text(page.properties?.['Brain ID']);
  if (actual !== id && !(allowBlank && !actual)) throw new Error('目录页 Brain ID 身份冲突');
}
function value(property) {
  if (property?.relation) {
    if (property.has_more) throw new Error('关系读回被截断');
    return property.relation.map(x => compact(x.id)).sort();
  }
  if (property?.rich_text || property?.title) return text(property);
  if ('select' in (property || {})) return property.select?.name ?? null;
  if ('date' in (property || {})) return property.date?.start ? new Date(property.date.start).toISOString() : null;
  if ('number' in (property || {})) return property.number;
  if ('url' in (property || {})) return property.url ?? null;
  return property;
}

/** Page响应只带前25个relation；只展开本次需比较的机器列，不跟随远端next_url。 */
async function completeRelations(page, pageId, properties, token, notionReq) {
  if (compact(page?.id) !== compact(pageId)) throw new Error('目录关系读回页面身份不符');
  const filled = { ...page.properties };
  const propertyKey = id => {
    if (typeof id !== 'string' || !id || id.length > 2000) throw new Error('目录关系属性身份无效');
    try { return decodeURIComponent(id); } catch { throw new Error('目录关系属性身份编码无效'); }
  };
  const uuid = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
  for (const [name, expected] of Object.entries(properties)) {
    const actual = filled[name];
    if (!Array.isArray(expected?.relation) || actual?.has_more !== true) continue;
    if (actual.type !== 'relation' || !Array.isArray(actual.relation)) throw new Error('目录关系分页属性形状无效');
    const key = propertyKey(actual.id), path = `/pages/${pageId}/properties/${encodeURIComponent(key)}?page_size=100`;
    const relation = [], seenIds = new Set(), cursors = new Set();
    let cursor = null, count = 0;
    do {
      if (++count > 100) throw new Error('目录关系分页超过上限');
      const response = await notionReq(token, `${path}${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`, 'GET');
      if (response?.object !== 'list' || response.type !== 'property_item' || !Array.isArray(response.results) ||
        typeof response.has_more !== 'boolean' || response.property_item?.type !== 'relation' ||
        propertyKey(response.property_item?.id) !== key) throw new Error('目录关系分页形状或属性身份无效');
      if (relation.length + response.results.length > 10000) throw new Error('目录关系分页条目超过上限');
      for (const item of response.results) {
        if (item?.object !== 'property_item' || item.type !== 'relation' || propertyKey(item.id) !== key ||
          typeof item.relation?.id !== 'string' || !uuid.test(item.relation.id)) throw new Error('目录关系分页条目身份无效');
        const relatedId = compact(item.relation.id);
        if (seenIds.has(relatedId)) throw new Error('目录关系分页条目重复');
        seenIds.add(relatedId); relation.push({ id: item.relation.id });
      }
      if (!response.has_more) {
        if (response.next_cursor != null) throw new Error('目录关系分页终态cursor无效');
        break;
      }
      if (typeof response.next_cursor !== 'string' || !response.next_cursor || response.next_cursor.length > 2000 || cursors.has(response.next_cursor)) {
        throw new Error('目录关系分页cursor缺失或循环');
      }
      cursor = response.next_cursor; cursors.add(cursor);
    } while (cursor);
    if (actual.relation.some(item => !seenIds.has(compact(item.id)))) throw new Error('目录关系分页快照不一致');
    filled[name] = { ...actual, relation, has_more: false };
  }
  return { ...page, properties: filled };
}

export async function projectDirectoryPage(pool, { token, dbId, row, properties, notionReq = defaultNotionReq, finalize = true }) {
  const links = (await pool.query(`SELECT entity_type,entity_id,external_id FROM projection_links
    WHERE target IN ('notion','notion-directory') AND entity_type=$1 AND entity_id=$2`, [row.table, row.id])).rows;
  if (new Set(links.map(l => compact(l.external_id))).size > 1) throw new Error('目录与旧writer链接冲突');
  let pageId = links[0]?.external_id || row.pageId;
  let existingPage;
  if (links[0] && row.pageId && compact(row.pageId) !== compact(links[0].external_id)) throw new Error('旧目录链接与来源页冲突');
  if (pageId) {
    existingPage = await notionReq(token, `/pages/${pageId}`, 'GET');
    assertPage(existingPage, dbId, row.id, true);
  } else {
    const found = await notionReq(token, `/databases/${dbId}/query`, 'POST', {
      filter: { property: 'Brain ID', rich_text: { equals: row.id } }, page_size: 100,
    });
    if (found.has_more || found.results.length > 1) throw new Error('目录 Brain ID 重复页');
    if (found.results[0]) { assertPage(found.results[0], dbId, row.id, false); pageId = found.results[0].id; existingPage = found.results[0]; }
    else if (!row.allowCreate) throw new Error('目录来源尚未建立可信页面映射');
  }
  if (pageId) {
    const occupied = (await pool.query(`SELECT entity_type,entity_id FROM projection_links
      WHERE target IN ('notion','notion-directory') AND external_id=$1 AND (entity_type<>$2 OR entity_id<>$3)`, [pageId, row.table, row.id])).rows;
    if (occupied.length) throw new Error('目录页已由其它真身占用');
  }
  if (!finalize && existingPage && text(existingPage.properties?.['Brain ID']) === row.id) return pageId;
  if (existingPage) existingPage = await completeRelations(existingPage, pageId, properties, token, notionReq);
  const unchanged = existingPage && Object.entries(properties).every(([key,expected])=>
    JSON.stringify(value(existingPage.properties?.[key]))===JSON.stringify(value(expected)));
  let readback = existingPage;
  if (!unchanged) {
    const written = await notionReq(token, pageId ? `/pages/${pageId}` : '/pages', pageId ? 'PATCH' : 'POST',
      { ...(pageId ? {} : { parent: { database_id: dbId } }), properties: { ...(pageId ? {} : row.createProperties), ...properties } });
    pageId ||= written.id;
    if (!pageId || (written.id && compact(written.id) !== compact(pageId))) throw new Error('目录写回身份不一致');
    readback = await notionReq(token, `/pages/${pageId}`, 'GET');
  }
  assertPage(readback, dbId, row.id, false);
  readback = await completeRelations(readback, pageId, properties, token, notionReq);
  for (const [key, expected] of Object.entries(properties)) {
    if (JSON.stringify(value(readback.properties?.[key])) !== JSON.stringify(value(expected))) throw new Error(`目录属性读回不一致: ${key}`);
  }
  if (finalize) await pool.query(`INSERT INTO projection_links(target,entity_type,entity_id,external_id,content_hash,last_synced_at)
    VALUES('notion-directory',$1,$2,$3,$4,NOW()) ON CONFLICT(target,entity_type,entity_id) DO UPDATE SET
    content_hash=EXCLUDED.content_hash,last_synced_at=NOW(),updated_at=NOW()
    WHERE projection_links.external_id=EXCLUDED.external_id RETURNING external_id`,
  [row.table, row.id, pageId, propsDigest({ database_id: dbId, properties })]).then(result => {
    if (result.rowCount === 0) throw new Error('目录链接已变化，拒绝成功收据');
  });
  return pageId;
}

export async function runDirectoryProjection(pool, { token, notionReq = defaultNotionReq, force = false, batchSize = 25, budgetMs = 60000, beforeSource, bodies = syncActivityBodies } = {}) {
  const deadline = Date.now() + Math.max(0, Math.min(60000, budgetMs));
  const request = notionReq;
  let cancelled, originalTimeout, locked, releaseError;
  function remaining() {
    if (cancelled) throw cancelled;
    const ms = Math.floor(deadline - Date.now());
    if (!(ms > 0)) throw new Error('目录单轮预算耗尽');
    return ms;
  }
  let requestMs = 0, requestCount = 0;
  const canStart = calls => remaining() > (calls + 1) * requestMs / Math.max(1, requestCount);
  notionReq = async (...args) => {
    remaining();
    const started = Date.now();
    try { return await request(...args); }
    finally { requestMs += Date.now() - started; requestCount++; }
  };
  const connection = await pool.connect();
  const setTimeoutMs = ms => connection.query("SELECT set_config('statement_timeout', $1, false)", [String(ms)]);
  const client = {
    async query(sql, params) {
      if (sql === 'ROLLBACK') return connection.query(sql);
      try {
        const ms = remaining();
        await setTimeoutMs(Math.min(ms, originalTimeout || ms));
        remaining();
        return await connection.query(sql, params);
      } catch (error) {
        if (error.code === '57014') cancelled = error;
        throw error;
      }
    },
  };
  try {
    remaining();
    const settings = await connection.query("SELECT setting::int AS ms FROM pg_settings WHERE name='statement_timeout'");
    originalTimeout = settings.rows[0].ms;
    locked = (await client.query('SELECT pg_try_advisory_lock($1) AS locked', [DIRECTORY_LOCK])).rows[0]?.locked;
    if (!locked) return { skipped: true, reason: 'busy' };
    const target = (await client.query('SELECT enabled,config,last_success_at FROM projection_targets WHERE target=$1', [DIRECTORY_TARGET])).rows[0];
    if (!target?.enabled) return { skipped: true, reason: 'not_configured' };
    if (!force && target.last_success_at && Date.now() - new Date(target.last_success_at).getTime() < 300000) return { skipped: true, reason: 'interval' };
    token ||= getToken();
    const dbs = { ...target.config.dbs };
    dbs.task_runs = await resolveDbId(client,'task_runs');
    dbs.runs = await resolveDbId(client,'runs');
    dbs.tasks = (await client.query("SELECT notion_db_id FROM notion_projection_map WHERE brain_table='tasks' AND direction='both' AND status='active' AND face='inlet' AND title='Tasks'")).rows[0]?.notion_db_id;
    await ensureDirectorySchemas({ dbs, token, notionReq });
    if (beforeSource) await beforeSource({ client, token, config: target.config, notionReq });
    await backfillWorkflowRunIdentity({pool:client});
    const sourceRows = buildDirectoryRows(await loadDirectorySource(client), target.config);
    for(const row of sourceRows.filter(r=>r.workflowObservation)) {
      const observation=row.workflowObservation;
      const relation=(records)=>({relation:[...new Set(records.map(r=>r.notion_id).filter(Boolean))].map(id=>({id}))});
      if(dbs.task_runs)row.properties['代码运行']=relation(observation.recentRuns.filter(r=>r.ledger==='task_runs'));
      if(dbs.runs)row.properties['其他运行']=relation(observation.recentRuns.filter(r=>r.ledger==='runs'));
      if(dbs.tasks)row.properties['关联任务']=relation(observation.recentTasks);
    }
    const catalogGap = row => row.layer==='value_streams' && row.gaps.includes('value_stream_empty') ? 'value_stream_empty' :
      row.layer==='areas' && !row.pageId ? 'area_page_binding_missing' : null;
    const catalogGaps = sourceRows.filter(catalogGap).map(r=>({id:r.id,gap:catalogGap(r)}));
    const rows = sourceRows.filter(r=>!catalogGap(r));
    const stateKey = 'directory_projection_pending';
    const state = (await client.query('SELECT value_json FROM working_memory WHERE key=$1', [stateKey])).rows[0]?.value_json || {};
    const pending = state.pages || {};
    const workflows = new Map(rows.filter(r => r.workflowObservation).map(r => [r.id, r]));
    const bodyPending = new Set((Array.isArray(state.body_pending) ? state.body_pending : []).filter(id => workflows.has(id)));
    const links = (await client.query("SELECT entity_type,entity_id,external_id FROM projection_links WHERE target IN ('notion','notion-directory')")).rows;
    const pages = new Map(), errors = [], gapRows = [], stat = { total: rows.length, processed: 0, synced: 0, incomplete: 0, failed: 0 };
    for (const row of rows) {
      const key = `${row.layer}:${row.id}`, found = links.filter(l => l.entity_type === row.table && l.entity_id === row.id);
      const ids = new Set([...found.map(l => l.external_id), row.pageId, pending[key]].filter(Boolean));
      if (new Set([...ids].map(compact)).size === 1) pages.set(key, [...ids][0]);
    }
    const start = Number.isInteger(state.cursor) && state.cursor < rows.length ? state.cursor : 0;
    const limit = Math.max(1, Math.min(25, batchSize));
    const count = Number.isInteger(state.batch_left) && state.batch_left >= 0 ? state.batch_left : limit;
    const batch = rows.slice(start, start + Math.min(count, limit));
    let left = batch.length;
    const saveState = async () => {
      const next = start + batch.length - left;
      const cursor = next >= rows.length ? 0 : next;
      const finishBodiesFirst = bodyPending.size > 0 && stat.failed === 0;
      await client.query(`INSERT INTO working_memory(key,value_json,updated_at) VALUES($1,$2::jsonb,NOW())
        ON CONFLICT(key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=NOW()`,
      [stateKey, JSON.stringify({ pages: pending, cursor, body_pending: [...bodyPending],
        batch_left: left > 0 || finishBodiesFirst ? left : undefined })]);
    };
    const identityDeadline = Date.now() + remaining() / 2;
    const prepared = [];
    for (const row of batch) {
      const key = `${row.layer}:${row.id}`;
      if (!pages.has(key)) {
        if (prepared.length && (Date.now() >= identityDeadline || !canStart(3))) break;
        try {
          const pageId = await projectDirectoryPage(client, { token, dbId: dbs[row.layer], row, notionReq, finalize: false,
            properties: { ...row.properties, '同步状态': { select: { name: '待核对' } } } });
          pages.set(key, pageId);
          pending[key] = pageId;
        } catch (error) {
          stat.failed++;
          errors.push({ layer: row.layer, id: row.id, code: error.message });
        }
        await saveState();
      }
      prepared.push(row);
    }
    const verified = new Set(), projectedWorkflows = new Map();
    for (const row of prepared) {
      const pageId = pages.get(`${row.layer}:${row.id}`);
      if (!pageId) { stat.processed++; left--; continue; }
      const checks = Object.values(row.relations).flat().filter(t => !verified.has(`${t.layer}:${t.id}`));
      if (stat.processed && !canStart(3 + checks.length)) break;
      stat.processed++;
      const gaps = [...row.gaps], relations = {};
      for (const [key, targets] of Object.entries(row.relations)) {
        const ids = targets.map(t => pages.get(`${t.layer}:${t.id}`));
        if (ids.some(id => !id) || ids.length > 100) gaps.push(`relation_unresolved:${key}`);
        else {
          let valid = true;
          for (const t of targets) {
            const targetKey = `${t.layer}:${t.id}`;
            if (verified.has(targetKey)) continue;
            try {
              assertPage(await notionReq(token, `/pages/${pages.get(targetKey)}`, 'GET'), dbs[t.layer], t.id, true);
              verified.add(targetKey);
            } catch { valid = false; gaps.push(`relation_identity_invalid:${key}`); }
          }
          if (valid) relations[key] = { relation: ids.map(id => ({ id })) };
        }
      }
      try {
        await projectDirectoryPage(client, { token, dbId: dbs[row.layer], row: { ...row, pageId }, notionReq,
          properties: { ...row.properties, ...relations, '同步状态': { select: { name: gaps.length ? '有缺口' : '已同步' } } } });
        if (row.workflowObservation) {
          projectedWorkflows.set(row.id, pageId);
          bodyPending.add(row.id);
        }
        if (gaps.length) { stat.incomplete++; gapRows.push({ layer: row.layer, id: row.id, gaps }); } else stat.synced++;
      } catch (error) { stat.failed++; errors.push({ layer: row.layer, id: row.id, code: error.message }); }
      left--;
      await saveState();
    }
    const workflowBody = await syncWorkflowBodies(client, {
      token, notionReq, rows: [...bodyPending].map(id => workflows.get(id)), limit: 25,
      canStart: count => (!count && !stat.processed) || canStart(11),
      verifyPage: async (row, pageId) => {
        if (projectedWorkflows.get(row.id) === pageId) return;
        if (compact(pages.get(`workflows:${row.id}`)) !== compact(pageId)) throw new Error('Workflow正文页面映射冲突');
        assertPage(await notionReq(token, `/pages/${pageId}`, 'GET'), dbs.workflows, row.id, false);
      },
      onSynced: async id => {
        bodyPending.delete(id);
        await saveState();
      },
    });
    if (workflowBody?.failed) {
      for (const { id } of workflowBody.errors) {
        bodyPending.delete(id);
        bodyPending.add(id);
      }
      stat.failed += workflowBody.failed;
      errors.push(...workflowBody.errors.map(e => ({ layer: 'workflows', id: e.id, code: e.error })));
    }
    await saveState();
    const deferred = left + bodyPending.size;
    // Activity正文为原有独立旁路，排在本棒Workflow验收之后。
    let body = null;
    try { body = bodies ? await bodies(client, { token, notionReq, canStart: () => canStart(4) }) : null; } catch (error) { body = { error: error.message }; }
    await client.query(`UPDATE projection_targets SET last_success_at=CASE WHEN $2=0 THEN NOW() ELSE last_success_at END,
      last_error=$3,updated_at=NOW() WHERE target=$1`, [DIRECTORY_TARGET, stat.failed + deferred, errors.length ? JSON.stringify(errors).slice(0, 4000) : null]);
    return { ...stat, deferred, status: stat.failed ? 'failed' : deferred || stat.incomplete || catalogGaps.length ? 'partial' : 'batch_verified', errors, catalog_gaps: catalogGaps, gap_rows: gapRows, body,workflow_body:workflowBody };
  } catch (error) {
    if (locked === undefined) releaseError = error;
    if (locked) await client.query('UPDATE projection_targets SET last_error=$2,updated_at=NOW() WHERE target=$1', [DIRECTORY_TARGET, error.message]).catch(() => {});
    throw error;
  } finally {
    try {
      if (locked) await connection.query('SELECT pg_advisory_unlock($1)', [DIRECTORY_LOCK]);
      if (originalTimeout !== undefined) await setTimeoutMs(originalTimeout);
    } catch (error) {
      releaseError = error;
    }
    connection.release(releaseError);
  }
}

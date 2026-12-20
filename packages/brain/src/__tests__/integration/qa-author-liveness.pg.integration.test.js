import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deviceLockFixture } from '../helpers/headed-device-pg-fixture.js';
import { boundAuthor } from '../helpers/qa-author-fixture.js';
import { hasBoundQaAuthor } from '../../lib/qa-author-liveness.js';

let fixture, pool;
describe('QA 作者真实路由与并发身份', { concurrent: false }, () => {
  beforeEach(async () => {
    fixture = await deviceLockFixture(); pool = fixture.pool;
    await pool.query(`ALTER TABLE tasks ADD COLUMN parent_task_id uuid;
      ALTER TABLE work_routing_receipts ADD COLUMN source text, ADD COLUMN source_id text,
        ADD COLUMN pipeline text, ADD COLUMN evidence jsonb, ADD COLUMN router_version text, ADD COLUMN supersedes_receipt_id uuid`);
  });
  afterEach(async () => { if (fixture) await fixture.close(); });

  it('当前父子绑定和正式路由才受保护，变更后旧版本不能获得豁免', async () => {
    const { parent, child, receipt } = boundAuthor();
    await pool.query(`INSERT INTO tasks(id,title,status,claimed_by,task_type,executor_kind,payload,result)
      VALUES($1,'parent',$2,$3,$4,$5,$6,$7)`, [parent.id,parent.status,parent.claimed_by,parent.task_type,
      parent.executor_kind,parent.payload,parent.result]);
    await pool.query(`INSERT INTO tasks(id,title,status,claimed_by,task_type,executor_kind,payload,parent_task_id)
      VALUES($1,'child',$2,$3,$4,$5,$6,$7)`, [child.id,child.status,child.claimed_by,child.task_type,
      child.executor_kind,child.payload,parent.id]);
    await pool.query(`INSERT INTO work_routing_receipts(id,task_id,source,source_id,work_kind,pipeline,canonical_task_type,evidence,router_version)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [receipt.id,receipt.task_id,receipt.source,receipt.source_id,
      receipt.work_kind,receipt.pipeline,receipt.canonical_task_type,receipt.evidence,receipt.router_version]);
    const readChild = async () => (await pool.query('SELECT *,xmin::text AS task_version FROM tasks WHERE id=$1',[child.id])).rows[0];
    const original = await readChild();
    expect(await hasBoundQaAuthor(pool, original)).toBe(true);
    await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,head_sha}',to_jsonb($2::text)) WHERE id=$1", [parent.id,'c'.repeat(40)]);
    expect(await hasBoundQaAuthor(pool, original)).toBe(false);
    await pool.query('UPDATE tasks SET result=$2 WHERE id=$1',[parent.id,parent.result]);
    expect(await hasBoundQaAuthor(pool, original)).toBe(true);
    await pool.query('INSERT INTO work_routing_receipts(id,task_id,supersedes_receipt_id) VALUES(gen_random_uuid(),$1,$2)', [child.id,receipt.id]);
    expect(await hasBoundQaAuthor(pool, original)).toBe(false);
    await pool.query('DELETE FROM work_routing_receipts WHERE supersedes_receipt_id=$1', [receipt.id]);
    await pool.query("UPDATE tasks SET claimed_by='other-owner' WHERE id=$1",[child.id]);
    expect(await hasBoundQaAuthor(pool, original)).toBe(false);
    expect(await hasBoundQaAuthor(pool, await readChild())).toBe(false);
  });
});

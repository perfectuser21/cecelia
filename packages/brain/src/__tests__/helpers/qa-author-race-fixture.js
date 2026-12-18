import { deviceLockFixture } from './headed-device-pg-fixture.js';
import { boundAuthor } from './qa-author-fixture.js';

export async function qaAuthorRaceFixture() {
  const fixture = await deviceLockFixture(), db = fixture.pool, subject = boundAuthor();
  await db.query(`ALTER TABLE tasks ADD COLUMN parent_task_id uuid, ADD COLUMN error_message text, ADD COLUMN created_at timestamptz DEFAULT now();
    ALTER TABLE task_runs ADD COLUMN started_at timestamptz;
    ALTER TABLE work_routing_receipts ADD COLUMN source text, ADD COLUMN source_id text,
      ADD COLUMN pipeline text, ADD COLUMN evidence jsonb, ADD COLUMN router_version text, ADD COLUMN supersedes_receipt_id uuid`);
  const { parent, child, receipt } = subject;
  const oldResult = structuredClone(parent.result); oldResult.ship_candidate.head_sha = 'c'.repeat(40);
  await db.query(`INSERT INTO tasks(id,title,status,claimed_by,task_type,executor_kind,payload,result)
    VALUES($1,'parent',$2,$3,$4,$5,$6,$7)`, [parent.id,parent.status,parent.claimed_by,parent.task_type,parent.executor_kind,parent.payload,oldResult]);
  await db.query(`INSERT INTO tasks(id,title,status,claimed_by,claimed_at,started_at,task_type,executor_kind,payload,parent_task_id)
    VALUES($1,'child',$2,$3,$4,$5,$6,$7,$8,$9)`, [child.id,child.status,child.claimed_by,child.claimed_at,child.started_at,child.task_type,child.executor_kind,child.payload,parent.id]);
  await db.query(`INSERT INTO work_routing_receipts(id,task_id,source,source_id,work_kind,pipeline,canonical_task_type,evidence,router_version)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [receipt.id,receipt.task_id,receipt.source,receipt.source_id,receipt.work_kind,receipt.pipeline,receipt.canonical_task_type,receipt.evidence,receipt.router_version]);
  const snapshot = (await db.query('SELECT *,xmin::text AS task_version FROM tasks WHERE id=$1',[child.id])).rows[0];
  return { fixture, db, subject, snapshot };
}

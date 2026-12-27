import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { codingReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';
import { codingPathwayCompletionError } from '../../lib/coding-pathway-completion.js';
import { buildTerminalUpdate } from '../../lib/task-terminal.js';

export function noChangeTerminalGateCases(database) {
  const db = { query: (...args) => database().query(...args) };

it.each(['completed', 'completed_no_pr'])('Director 自报无改动不能通过真实 SQL 终态门 %s', async status => {
  const id = randomUUID();
  const result = codingReceipt(id);
  delete result.coding_pathway_verification.pr_url;
  delete result.coding_pathway_verification.head_sha;
  result.ci_duplicate_investigation = { verdict: 'no_remaining_duplicate_execution' };
  result.coding_no_change_verification = { verdict: 'PASS', qa_actor: 'another-agent' };
  const payload = { director_request: true, work_kind: 'coding_mutation' };
  const claimed_by = result.coding_pathway_selection.actor;
  await db.query("INSERT INTO tasks(id,task_type,status,claimed_by,payload,result) VALUES($1,'codex_dev','in_progress',$2,$3,$4)",
    [id, claimed_by, payload, result]);
  const task = { id, task_type: 'codex_dev', status: 'in_progress', claimed_by, payload, result };
  expect(codingPathwayCompletionError(task, status)?.code).toBe('DIRECTOR_PR_REQUIRED');
  const { sql, params } = buildTerminalUpdate(id, status, { onlyIfStatus: 'in_progress' });
  expect((await db.query(sql, params)).rowCount).toBe(0);
  expect((await db.query('SELECT status FROM tasks WHERE id=$1', [id])).rows[0].status).toBe('in_progress');
});

}

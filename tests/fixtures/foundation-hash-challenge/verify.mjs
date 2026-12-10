import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export async function verifyWorkflowDelivery({ run, runDir, result }) {
  const challenge = run.input.challenge;
  if (typeof challenge !== 'string' || !/^[a-f0-9]{32}$/.test(challenge)) return { verified: false };
  const base = join(runDir, 'workflow-agent');
  const fact = JSON.parse(await readFile(join(base, 'workspace/digest.json'), 'utf8'));
  const events = (await readFile(join(base, 'native.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const parent = events.find(event => event.type === 'thread.started')?.thread_id;
  const child = fact.child_thread_id;
  const sha256 = createHash('sha256').update(challenge, 'utf8').digest('hex');
  const evidence = [{ ref: 'sha256:' + sha256 }, { ref: 'parent:' + parent }, { ref: 'child:' + child }];
  const valid = UUID.test(parent) && UUID.test(child) && parent !== child
    && events.some(event => event.type === 'turn.completed')
    && events.some(event => event.type === 'item.completed' && event.item?.type === 'collab_tool_call'
      && event.item.sender_thread_id === parent && event.item.status === 'completed')
    && fact.task_id === run.task_id && fact.run_id === run.run_id
    && fact.challenge === challenge && fact.sha256 === sha256
    && result.task_id === run.task_id && result.run_id === run.run_id && result.status === 'completed'
    && JSON.stringify(result.evidence) === JSON.stringify(evidence);
  return valid ? { verified: true, evidence } : { verified: false };
}

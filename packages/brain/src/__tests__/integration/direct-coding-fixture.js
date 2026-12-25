export const decision = {
  topic: '按任务来源区分 Director 与直接编程的验收，覆盖 #7428',
  decision: '用户明确批准按任务来源区分验收，覆盖 #7428。仅能核实由 Codex 直接发起、无原工作区读取要求的编程单，允许用主线包含关系、现役功能实测和正式发布证据验收。Director 发起的任务仍须有真实读取回执。不补造历史记录，不扩大访问权限。',
  reason: '#7428 已合并并在后继版本中运行，原单需按真实任务来源核验。原租约已过期，沿原任务使用受保护的验收恢复流程。',
};

export function route(grant, authority = false) {
  const key = name => grant.direct[authority ? 'authority_' + name : name];
  return {
    id: key('receipt_id'), task_id: authority ? grant.authority_id : grant.id,
    source: 'api', source_id: key('source_id'), work_kind: 'coding_mutation', repo: 'cecelia',
    pipeline: 'headed_development', canonical_task_type: 'dev', orchestrator: 'headed-session',
    anchor_generation: 1, supersedes_receipt_id: null,
    evidence: { source: 'api', branch: key('branch'), base_sha: key('base_sha') },
  };
}

export async function seedSource(db, grant) {
  await db.query(`
    CREATE TABLE decisions(id uuid PRIMARY KEY, status text, made_by text, superseded_by uuid,
      topic text, decision text, reason text);
    CREATE TABLE work_routing_receipts(id uuid PRIMARY KEY,task_id uuid,source text,source_id text,
      work_kind text,repo text,pipeline text,canonical_task_type text,orchestrator text,
      anchor_generation int,supersedes_receipt_id uuid,evidence jsonb);
    CREATE TABLE task_leases(task_id uuid PRIMARY KEY,claimer text,source text,claimed_at timestamptz,
      lease_until timestamptz,released_at timestamptz,release_reason text,on_expire text,requeue_count int);
    CREATE TABLE task_runs(task_id uuid,run_id uuid,context jsonb,result jsonb,ended_at timestamptz,status text);
    CREATE TABLE initiative_runs(current_task_id uuid);
    CREATE TABLE headed_task_takeovers(task_id uuid);
    CREATE TABLE kernel_controller_sessions(task_id uuid,status text);
    CREATE TABLE capacity_reservations(task_id uuid,status text);
    CREATE TABLE device_locks(locked_by text);
    CREATE TABLE callback_queue(task_id uuid,processed_at timestamptz);
    CREATE TABLE task_dependencies(from_task_id uuid,status text);
    CREATE TABLE harness_gaps(source_task_id uuid,status text);
    CREATE TABLE harness_gap_dependencies(source_task_id uuid,status text);
    CREATE TABLE pending_actions(status text,params jsonb,context jsonb,signature text);
    CREATE TABLE projection_commands(entity_id uuid,entity_type text,command_type text)
  `);
  await db.query("INSERT INTO decisions VALUES ($1,'active','user',NULL,$2,$3,$4)",
    [grant.direct.decision_id, decision.topic, decision.decision, decision.reason]);
  for (const authority of [true, false]) {
    const row = route(grant, authority);
    const epoch = authority ? grant.authority_epoch : grant.epoch;
    await db.query('INSERT INTO work_routing_receipts SELECT * FROM jsonb_populate_record(NULL::work_routing_receipts,$1)', [row]);
    await db.query(`INSERT INTO task_leases VALUES ($1,'interactive-dev-skill','claim',$2,
      CASE WHEN $3 THEN now()+interval '1 hour' ELSE now()-interval '2 hours' END,
      CASE WHEN $3 THEN NULL ELSE now()-interval '1 hour' END,
      CASE WHEN $3 THEN NULL ELSE 'expired_requeued' END,'requeue',CASE WHEN $3 THEN 0 ELSE 1 END)`,
    [row.task_id, epoch, authority]);
    await db.query(`INSERT INTO task_events(task_id,event_type,payload) VALUES ($1,'pstack_supervisor_bound',
      jsonb_build_object('epoch',extract(epoch FROM $2::timestamptz)::text,'owner_sha256',$3::text))`,
    [row.task_id, epoch, authority ? grant.authority_owner_sha256 : grant.owner_sha256]);
  }
}

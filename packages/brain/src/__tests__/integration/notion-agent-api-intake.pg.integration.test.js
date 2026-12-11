import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createIntakeTestDatabase } from '../fixtures/task-intake-db.js';
const notion = vi.hoisted(() => vi.fn());
vi.mock('../../recurring-notion-sync.js', () => ({ notionReq: notion, getToken: () => 'fixture' }));
import { ingestDelegatedPage, NOTION_TASKS_DB } from '../../notion-push-sync.js';
let fixture;
beforeAll(async () => {
 fixture = await createIntakeTestDatabase();
 await fixture.pool.query('CREATE TABLE skill_registry(name text, status text, metadata jsonb)');
 await fixture.pool.query('INSERT INTO skill_registry VALUES($1,$2,$3)', ['known','active',JSON.stringify({agent_api:{source_commit:'a'.repeat(40),bundle_sha256:'b'.repeat(64)}})]);
});
afterAll(async () => { await fixture?.close(); });
it('并发入站在真实路由、事务与唯一约束下只创建一条任务和收据', async () => {
 const id=randomUUID();
 const page={object:'page',id,parent:{type:'database_id',database_id:NOTION_TASKS_DB},properties:{Name:{title:[{plain_text:'并发任务'}]},Description:{rich_text:[{plain_text:'[agent-api-skill:known]'}]}}};
 const env={NOTION_AGENT_API_SKILL_ENABLED:'true',AGENT_API_SKILLS_ENABLED:'true',OPENAI_AGENTS_API_KEY:'fixture-key',AGENT_SKILL_BUNDLE_ROOT:'/fixture/bundles',NOTION_TENANT_MAP:JSON.stringify({[NOTION_TASKS_DB]:'fixture'})};
 notion.mockImplementation(async (_t,_p,method)=>method==='GET'?{results:[{type:'paragraph',paragraph:{rich_text:[{plain_text:'隔离测试正文'}]}}],has_more:false}:{});
 const results=await Promise.all(Array.from({length:5},()=>ingestDelegatedPage(fixture.pool,'fixture',page,{env,readAgentSkillBundle:async()=>({})})));
 expect(new Set(results.map(r=>r.taskId)).size).toBe(1);
 const rows=await fixture.pool.query(`SELECT t.id,t.tenant_id,t.description,t.payload FROM tasks t JOIN work_routing_receipts r ON r.task_id=t.id WHERE r.source=$1 AND r.source_id=$2`,['inbox',`agent-api-skill:fixture:${id}`]);
 expect(rows.rows).toHaveLength(1);
 expect(rows.rows[0]).toMatchObject({tenant_id:'fixture',description:'隔离测试正文',payload:{execution_mode:'agents-api-skill',headed_manual:true}});
});

import './helpers/tasks-review-effects.js';
import { beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { codingReceipt } from './helpers/coding-pathway-receipt.js';
import router from '../tasks.js';
import { getReviewEffects } from './helpers/tasks-review-effects.js';

const effects=getReviewEffects();
const id='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
let app, task, updates;
beforeEach(() => {
  task={id,status:'in_progress',claimed_by:'synthetic-owner',executor_kind:'headed-session',task_type:'dev',
    orchestrator:null,review_required_raw:'true',review_status:'approved',pr_url:null,pr_merged_at:null,payload:{},result:codingReceipt(id)};
  task.claimed_by=task.result.coding_pathway_selection.actor;
  updates=[];
  effects.query.mockImplementation(async (sql,params) => {
    if (/^SELECT/i.test(sql.trim()) && /FROM tasks WHERE id = \$1/.test(sql)) {
      return {rows:/okr_initiative_id/.test(sql)?[]:[{...task}]};
    }
    if (/^UPDATE tasks SET/.test(sql.trim())) {
      updates.push({sql,params});
      if (/status = \$1/.test(sql)) task.status=params[0];
      return {rows:[{status:task.status,updated_at:'synthetic-time',started_at:'synthetic-time',completed_at:'synthetic-time'}]};
    }
    throw Error('unexpected_SQL: '+sql);
  });
  app=express(); app.use(express.json()); app.use('/api/brain',router);
});
const patch=body=>request(app).patch('/api/brain/tasks/'+id).send(body);

describe('真实PATCH完成审查门只允许明确approved', () => {
  it.each(['rejected','unknown','pending',null,'',' ','APPROVED','approved '])('required=true review=%s 必须422，不写completed或触发终态副作用',async review => {
    task.review_status=review;
    const res=await patch({status:'completed',result:{synthetic_fact:'must_not_complete'}});
    expect(res.status).toBe(422); expect(res.body.code).toBe('REVIEW_NOT_APPROVED');
    expect(res.body.current_review_status).toBe(review||null);
    expect(effects.block).toHaveBeenCalledWith(id,expect.objectContaining({reason:'review_not_approved'}));
    expect(updates).toEqual([]); expect(task.status).toBe('in_progress');
    expect(effects.emit).not.toHaveBeenCalled(); expect(effects.terminal).not.toHaveBeenCalled();
  });
  it('请求自称approved不能覆盖数据库的rejected',async () => {
    task.review_status='rejected';const res=await patch({status:'completed',review_status:'approved'});
    expect(res.status).toBe(422);expect(res.body.current_review_status).toBe('rejected');expect(updates).toEqual([]);
  });
  it('blocked委托失败返回500且仍不得写completed',async () => {
    task.review_status='rejected';effects.block.mockRejectedValueOnce(Error('synthetic_block_failure'));
    const res=await patch({status:'completed'});
    expect(res.status).toBe(500);expect(updates).toEqual([]);
    expect(effects.emit).not.toHaveBeenCalled();expect(effects.terminal).not.toHaveBeenCalled();
  });
  it('审核通过也不得用其他claim的编码凭证结单',async()=>{
    task.claimed_by='different-owner';const res=await patch({status:'completed'});
    expect(res.status).toBe(422);expect(res.body.code).toBe('CODING_PATHWAY_VERIFICATION_REQUIRED');expect(updates).toEqual([]);expect(effects.terminal).not.toHaveBeenCalled();
  });
  it('approved从in_progress完成，保真实写入/事件/终态钩子',async () => {
    const res=await patch({status:'completed'});
    expect(res.status).toBe(200); expect(res.body.success).toBe(true); expect(res.body.status).toBe('completed');
    expect(updates).toHaveLength(1);expect(updates[0].params[0]).toBe('completed');
    expect(effects.block).not.toHaveBeenCalled(); expect(effects.emit).toHaveBeenCalledWith('task_status_changed',expect.objectContaining({task_id:id,from:'in_progress',to:'completed'}));
    expect(effects.terminal).toHaveBeenCalledTimes(1);
  });
  it('blocked审核通过仍可重试完成',async () => {
    task.status='blocked'; const res=await patch({status:'completed'});
    expect(res.status).toBe(200);expect(res.body.status).toBe('completed');expect(updates).toHaveLength(1);
  });
  it.each(['false',null])('不要求审核%s时保普通完成路径',async required => {
    task.review_required_raw=required;task.review_status='rejected';const res=await patch({status:'completed'});
    expect(res.status).toBe(200);expect(res.body.status).toBe('completed');expect(updates).toHaveLength(1);
  });
  it('completed同态补result不重审/不重发终态副作用',async () => {
    task.status='completed';task.review_status='rejected';const res=await patch({status:'completed',result:{synthetic_fact:'readback'}});
    expect(res.status).toBe(200);expect(updates).toHaveLength(1);expect(updates[0].sql).not.toMatch(/status = \$/);
    expect(effects.block).not.toHaveBeenCalled();expect(effects.emit).not.toHaveBeenCalled();expect(effects.terminal).not.toHaveBeenCalled();
  });
  it('未终态纯result补写不擅加审核门',async () => {
    task.review_status='rejected';const res=await patch({result:{synthetic_fact:'progress'}});
    expect(res.status).toBe(200);expect(res.body.status).toBe('in_progress');expect(effects.block).not.toHaveBeenCalled();
  });
  it('approved仍不能绕过未合PR门',async () => {
    task.pr_url='https://github.com/synthetic/owned/pull/1';const res=await patch({status:'completed'});
    expect(res.status).toBe(422);expect(res.body.code).toBe('PR_NOT_MERGED');expect(updates).toEqual([]);
  });
  it('首次随result上报OPEN PR不能直接完成，真实PR核验未过不写状态',async()=>{
    const error=Object.assign(Error('PR_NOT_MERGED'),{code:'PR_NOT_MERGED'});effects.verifyPr.mockRejectedValue(error);
    const res=await patch({status:'completed',result:{pr_url:'https://github.com/owned/repo/pull/1',merged:true}});
    expect(res.status).toBe(422);expect(res.body.code).toBe('PR_NOT_MERGED');expect(updates).toEqual([]);expect(effects.terminal).not.toHaveBeenCalled();
  });
  it('已存PR但合并缓存为空，真实核验MERGED后可完成，不被旧缓存挡住',async()=>{
    task.pr_url='https://github.com/owned/repo/pull/1';task.pr_merged_at=null;
    effects.verifyPr.mockResolvedValue({url:task.pr_url,mergedAt:'2026-11-14T00:00:00Z'});
    const res=await patch({status:'completed',result:{pr_url:task.pr_url}});
    expect(res.status).toBe(200);expect(updates).toHaveLength(1);expect(effects.verifyPr).toHaveBeenCalledWith(expect.objectContaining({pr_url:task.pr_url,pr_merged_at:null}),expect.any(Object),
      {workspace:{db:expect.objectContaining({query:expect.any(Function)})}});
  });
  it.each(['code_review','pr_review','research'])('%s可完成合并前评审，OPEN嵌套引用不调用PR查询',async task_type=>{
    const {verifyTaskCompletionPr}=await vi.importActual('../../lib/task-completion-pr.js');
    const url='https://github.com/owned/repo/pull/10',readPr=vi.fn().mockResolvedValue({url,state:'OPEN',mergedAt:null});
    task.task_type=task_type;task.review_required_raw='false';task.payload={pr_url:url};task.result={pr_url:url};
    effects.verifyPr.mockImplementation((current,body)=>verifyTaskCompletionPr(current,body,{readPr}));
    const res=await patch({status:'completed',result:{pr_url:url,verdict:'APPROVED'}});
    expect(res.status).toBe(200);expect(updates).toHaveLength(1);expect(effects.terminal).toHaveBeenCalledOnce();expect(readPr).not.toHaveBeenCalled();
  });
});

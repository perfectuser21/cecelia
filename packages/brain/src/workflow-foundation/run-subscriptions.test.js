import {randomUUID} from 'node:crypto';
import {afterEach,expect,it,vi} from 'vitest';
import {enqueueRunReviews,reviewSubscriptions} from './run-subscriptions.js';

const subscription={tenant_id:'example-tenant',machine_id:'fixture-host',workflow_id:randomUUID(),release_id:randomUUID()};
const config='CECELIA_RUN_REVIEW_SUBSCRIPTIONS';
afterEach(()=>vi.unstubAllEnvs());

it('运行订阅没有默认租户，错配、缺字段、同租户同机多入口均不自动派单',async()=>{
  const db={query:vi.fn()};
  for(const value of [undefined,'','{','null','{}','[]',
    ...[[{...subscription,tenant_id:' '}],[{...subscription,release_id:null}],
      [{...subscription,extra:true}],[{...subscription,workflow_id:'no'}],
      [subscription,{...subscription,release_id:randomUUID()}]].map(x=>JSON.stringify(x))]){
    vi.stubEnv(config,value);
    expect(reviewSubscriptions()).toEqual([]);
    await enqueueRunReviews(db,subscription.machine_id);
  }
  expect(db.query).not.toHaveBeenCalled();
});

it('运行订阅隔离机器，支持不同租户各自配置',async()=>{
  const routes=[subscription,{...subscription,tenant_id:'tenant-b'}];
  vi.stubEnv(config,JSON.stringify(routes));
  expect(reviewSubscriptions()).toEqual(routes);
  const db={query:vi.fn()};
  await enqueueRunReviews(db,'unbound-machine');
  expect(db.query).not.toHaveBeenCalled();
});

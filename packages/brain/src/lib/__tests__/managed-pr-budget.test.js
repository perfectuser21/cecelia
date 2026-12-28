import {expect,it,vi} from 'vitest';
import {createManagedPrBudget} from '../managed-pr-budget.js';

it('共享预算取消后等待所有并发请求结束，再允许外层释放连接',async()=>{
 let finish,wasAborted=false;
 const slow=new Promise(resolve=>{finish=resolve;});
 const fetchFn=vi.fn((_url,{signal})=>new Promise((resolve,reject)=>{
  signal.addEventListener('abort',()=>{wasAborted=true;slow.then(()=>reject(Error('aborted')));},{once:true});
 }));
 const client={query:vi.fn(async()=>({rows:[]}))};
 const budget=createManagedPrBudget(client,{deadline:Date.now()+10000,network:{fetchFn},alreadyInTransaction:true});
 const requests=[budget.fetchFn('https://api.github.com/a'),budget.fetchFn('https://api.github.com/b')];
 const completed=Promise.allSettled(requests);budget.abort(Error('timeout'));
 let settled=false;const settling=budget.settle().then(()=>{settled=true;});
 await Promise.resolve();expect(wasAborted).toBe(true);expect(settled).toBe(false);
 finish();await settling;await completed;expect(settled).toBe(true);budget.close();
});

it('事务内查询使用剩余预算，取消后不再发出任何查询',async()=>{
 const client={query:vi.fn(async()=>({rows:[]}))};
 const budget=createManagedPrBudget(client,{deadline:Date.now()+10000,alreadyInTransaction:true});
 await budget.db.query('SELECT 1');
 expect(client.query.mock.calls[0][0]).toMatch(/set_config\('statement_timeout'/);
 expect(client.query.mock.calls[1][0]).toBe('SELECT 1');
 budget.abort(Error('timeout'));await expect(budget.db.query('SELECT 2')).rejects.toThrow('timeout');
 expect(client.query).toHaveBeenCalledTimes(2);budget.close();await budget.settle();
});

// A real child process keeps stdin open across the entire JSONL handshake.
// The injected action runs only when a goal becomes active.
export function appServerFixture(action='finishTurn();') {
  return `
    const fs=require('node:fs'), assert=require('node:assert/strict');
    const threadId='92abf594-b928-4275-b0aa-e6673f5e65e3', turnId=require('node:crypto').randomUUID();
    const thread={id:threadId,ephemeral:false,cwd:process.cwd(),turns:[]};
    const send=message=>console.log(JSON.stringify(message));
    const notify=(method,params)=>send({method,params:{threadId,...params}});
    let goal=fs.existsSync('goal.json')?JSON.parse(fs.readFileSync('goal.json')):null;
    function runGoal() {
      if(goal?.status!=='active')return;
      notify('turn/started',{turn:{id:turnId,status:'inProgress',items:[]}});
      ${action}
    }
    function finishTurn() {
      goal.status='complete';
      notify('turn/completed',{turn:{id:turnId,status:'completed',items:[]}});
    }
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {method,id,params}=JSON.parse(line);
      const reply=result=>send({id,result});
      fs.appendFileSync('requests.jsonl',line+'\\n');
      switch(method){
        case 'initialize': return reply({userAgent:'test-app-server'});
        case 'initialized': return;
        case 'thread/start':
          assert.equal(params.ephemeral,false);
          assert.equal(params.cwd,thread.cwd);
          reply({thread,model:'fixture-parent'});
          return send({method:'thread/started',params:{thread}});
        case 'thread/resume':
          assert.equal(params.threadId,threadId);
          reply({thread,model:'fixture-parent'});
          return runGoal();
        case 'thread/goal/get':
          assert.equal(params.threadId,threadId);
          return reply({goal});
        case 'thread/goal/set': {
          assert.equal(params.threadId,threadId);
          goal={...goal,...params};
          assert(goal.objective);
          fs.writeFileSync('goal.json',JSON.stringify(goal));
          reply({goal});
          return runGoal();
        }
        default: throw Error('Unexpected method '+method);
      }
    });
  `;
}

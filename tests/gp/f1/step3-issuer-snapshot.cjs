// 两个快照各在独立离线进程运行。仅替换模型事件、GitHub 和存储。实际启动两条命令、签发、HTTP 写入及读回。
const assert=require('node:assert/strict');
const express=require('express');
const {once}=require('node:events');
const {createHash,generateKeyPairSync,randomUUID}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const {pathToFileURL}=require('node:url');
const root=pathToFileURL(process.cwd()+'/packages/brain/').href;
const localFetch=globalThis.fetch;
(async()=>{
const {createPotetoQaLedger,runManagedPotetoQa}=await import(root+'scripts/fleet-worker/poteto-qa-ledger.mjs');
const {createCodingMergeGateRouter}=await import(root+'src/routes/coding-merge-gate.js');
const {issuePotetoQa,potetoQaObservationDigest}=await import(root+'scripts/fleet-worker/poteto-qa-issuer.mjs');
const {readIndependentE2E}=await import(root+'src/lib/poteto-independent-e2e.js');
const hash = x => createHash('sha256').update(x).digest('hex');
const criterion = '去重后保留两项';
const stdin = 'x x y';
const image=process.env.POTETO_DIRECT_TEST_IMAGE;
const fs=require('node:fs');
const path=require('node:path');
const programs=['s => s.split(" ").length','s => new Set(s.split(" ")).size'];
const {execFileSync}=require('node:child_process');
const gitEnv={PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'};
// 宿主验收使用真实 Git 对象和产品 Docker 驱动。断网快照内禁止嵌套 Docker。
function setupRepository(repoDir) {
	const git=(...args)=>require('node:child_process').execFileSync('git',['-C',repoDir,...args],{encoding:'utf8',env:gitEnv}).trim();
	git('init','-q','-b','fixture');
	const revisions=[];
	for(const [index,source] of [...programs,programs[1]].entries()){
		const code='console.log(('+source+')(require("fs").readFileSync(0,"utf8")))'+(index===2?';process.exitCode=1':'');
		fs.writeFileSync(path.join(repoDir,'count.cjs'),code);
		git('add','count.cjs');
		git('-c','user.name=test','-c','user.email=test@example.invalid','commit','-qm','fixture');
		const revision=git('rev-parse','HEAD');
		revisions.push(revision);
		assert.match(revision,/^[a-f0-9]{40}$/);
	}
	assert.equal(new Set(revisions).size,3);
	fs.writeFileSync(path.join(repoDir,'count.cjs'),'throw Error("working tree must not run")');
	return revisions;
}

async function exercise(mode,repoDir,revisions) {
	const id = randomUUID(), actor = 'dev', qaActor = 'reviewer', branch = 'cp-integration';
	const {privateKey, publicKey} = generateKeyPairSync('ed25519');
	const [base, head] = [revisions[0],revisions[mode==='命令失败'?2:1]];
	const repo = 'perfectuser21/cecelia', pr = 41, pr_url = 'https://github.com/'+repo+'/pull/'+pr;
	const acceptance = [criterion], playbook = 'bug-fix', source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
	const pin = { task_id:id, repo, pr, base, head, run_id:randomUUID(), development_run_id:null,
		criteria_sha256:hash(JSON.stringify(acceptance)) };
	const {codingStageReceipt}=await import(root+'src/routes/__tests__/helpers/coding-pathway-receipt.js');
	const result=codingStageReceipt(id);
	Object.assign(result.coding_pathway_selection,{actor,intent:'验证去重',acceptance,playbook,source_revision});
	Object.assign(result.ship_candidate,{actor,head_sha:head});
	const stage=result.coding_pathway_stage_verification;
	Object.assign(stage,{actor,head_sha:head,source_revision,pending_criteria:[]});
	stage.evidence[0].criterion=criterion;
	const task = {id,claimed_by:actor,status:'in_progress',task_type:'dev',executor_kind:'headed-session',result,
		payload:{branch,repo:'cecelia',base_sha:base,routing_receipt_id:randomUUID(),work_kind:'coding_mutation',headed_manual:'true'}};
	const calls = [], threads = [], writes = [];
	let observed;
	// 在断网只读容器内，按提交各取一个独立归档，运行同一入口。宿主额外覆盖嵌套容器驱动。
	function execute(revision,input,entry='count.cjs',args=[]) {
		assert.ok([base,head].includes(revision));
		const cwd=fs.mkdtempSync(path.join(repoDir,'extract-'));
		try {
			const archive=execFileSync('git',['-C',repoDir,'archive','--format=tar',revision],{env:gitEnv});
			execFileSync('tar',['-xf','-'],{cwd,input:archive,env:gitEnv});
			assert.ok(fs.lstatSync(path.join(cwd,entry)).isFile());
			const run=spawnSync(process.execPath,['--','./'+entry,...args],{cwd,input,encoding:'utf8',env:{},timeout:5000});
			if(run.error)throw run.error;
			assert.equal(run.status,mode==='命令失败' && revision===head ? 1 : 0);
			calls.push([revision,input,run.stdout.trim()]);
			return {revision,code:run.status,stdout:run.stdout,stderr:run.stderr};
		} finally { fs.rmSync(cwd,{recursive:true,force:true}); }
	}
	function events(answer,items=[]) {
		const thread_id=randomUUID();
		threads.push(thread_id);
		return [{type:'thread.started',thread_id},{type:'turn.started'},...items,
			{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(answer)}},
			{type:'turn.completed'}].map(row=>JSON.stringify(row)).join('\n');
	}
	async function runRevision(request) {
		const run=execute(request.revision,request.stdin);
		const passed=run.stdout.trim()==='2';
		const record={provider:'codex',code:0,repo,revision:run.revision,actor:request.qa_actor,
			qa_run_id:request.qa_run_id,stdin_sha256:hash(request.stdin),observations:[{criterion,passed,
				observation:run.stdout,bytes:Buffer.from(run.stdout),case_id:null,case_pin:{kind:'sha256',value:hash(stdin)}}]};
		return {...record,stdout:events({verdict:passed?'PASS':'FAIL',evidence_sha256:potetoQaObservationDigest(record)})};
	}
	async function runSession(request,{compareCli,prepareDirectCli}) {
		const args={entry:'count.cjs',args:[],stdin};
		// 正式执行器生成受检归档流和运行参数。断网容器内只替换容器启动边界。
		const inSandbox=async input=>{
			assert.equal(input.repoDir,repoDir);
			assert.deepEqual(input.operation,{entry:'count.cjs',args:[],stdin});
			const plan=await prepareDirectCli(input,process.execPath);
			const cwd=fs.mkdtempSync(path.join(repoDir,'standalone-'));
			try {
				const child=require('node:child_process').execFile('/bin/sh',plan.argv,{
					cwd,env:{PATH:path.dirname(process.execPath)+':/usr/bin:/bin',TMPDIR:repoDir},
					timeout:8000,maxBuffer:65536
				});
				let stdout='',stderr='';
				child.stdout.on('data',chunk=>stdout+=chunk);
				child.stderr.on('data',chunk=>stderr+=chunk);
				const [[code,signal]]=await Promise.all([once(child,'close'),plan.writeArchive(child.stdin)]);
				assert.equal(signal,null);
				return {code,stdout,stderr};
			} finally { fs.rmSync(cwd,{recursive:true,force:true}); }
		};
		const comparison=await compareCli({...request,repoDir},args,image?undefined:inSandbox);
		const {digest,evidence:pair}=comparison, receipt=JSON.stringify(comparison);
		{
			assert.equal(pair.base.code,0);
			assert.equal(pair.head.code,mode==='命令失败'?1:0);
			for(const row of [pair.base,pair.head])calls.push([row.revision,pair.operation.stdin,row.stdout.trim()]);
		}
		const call={type:'mcp_tool_call',id:'compare',server:'direct',tool:'compare_cli',arguments:args};
		const passed=pair.head.stdout.trim()==='2' && pair.base.stdout.trim()==='3';
		const answer={digest,verdict:passed?'PASS+NOTES':'FAIL',notes:'已对照两版',
			checks:[{criterion,passed,reason:pair.base.stdout+' -> '+pair.head.stdout}]};
		if(mode==='漂移')task.claimed_by='other';
		if(mode==='失败')answer.verdict='FAIL';
		const session={receipt,stdout:events(answer,mode==='缺证'?[]:[{type:'item.started',item:call},
			{type:'item.completed',item:{...call,status:'completed',result:{content:[{type:'text',text:receipt}]}}}])};
		observed={session,answer,pair};
		return session;
	}
	// PR 数据保持不变，单独改变 GitHub 的实时主线。仅替换外部存储和远程读取。
	let live=base;
	const token=randomUUID();
	process.env.CECELIA_INTERNAL_TOKEN=token;
	process.env.GITHUB_TOKEN=randomUUID();
	globalThis.fetch=async url=>Response.json(String(url).endsWith('/git/ref/heads/main')
		? {ref:'refs/heads/main',object:{type:'commit',sha:live}}
		: {number:pr,html_url:pr_url,state:'open',draft:false,merged:false,
			head:{sha:head,ref:branch,repo:{full_name:repo}},base:{ref:'main',sha:base,repo:{full_name:repo,default_branch:'main'}}});
	const pool={query:async (sql,values)=>{
		if (sql.includes('UPDATE tasks')) {
			result.independent_e2e=values[3];
			writes.push(readIndependentE2E(task,pin,publicKey));
			return {rows:[{independent_e2e:result.independent_e2e}]};
		}
		return {rows:[{...task,canonical_f1_required:false,canonical_f1_route_valid:true}]};
	}};
	const app=express();
	app.use(express.json(),createCodingMergeGateRouter({pool,independentPublicKey:publicKey,
		transaction:(db,_id,fn)=>fn(db),readCandidateImpact:async()=>({required:false})}));
	// 在断网验收镜像中直接使用 Node 的回环 HTTP，不依赖开发机的测试客户端。
	async function api(method,body) {
		const server=app.listen(0,'127.0.0.1');
		try {
			await once(server,'listening');
			const url='http://127.0.0.1:'+server.address().port+'/candidate/independent?'+new URLSearchParams({repo,pr,base,head});
			const r=await localFetch(url,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
				body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
			return {status:r.status,body:await r.json()};
		} finally {
			server.close();
			server.closeAllConnections();
		}
	}
	// 模拟独立会话结束后、写入前才出现拒绝。不能只靠签发前检查拦截。
	async function checkRejectedBeforeWrite(envelope) {
		const rejection={exit_code:88,head,base,run_id:randomUUID()};
		const prior=structuredClone(rejection);
		result.coding_pathway_qa_failure=rejection;
		const response=await api('POST',{independent_e2e:envelope});
		assert.equal(response.status,409);
		assert.equal(response.body.code,'CODING_MERGE_INDEPENDENT_UNVERIFIED');
		assert.deepEqual(result.coding_pathway_qa_failure,prior);
		assert.equal(result.independent_e2e,undefined);
		assert.equal(writes.length,0);
	}
	// 受管账本实际组装 URL 和查询参数，测试只提供外部响应和本机 Brain 路由。
	const external={brainUrl:'http://brain.invalid',brainToken:token,
		githubToken:process.env.GITHUB_TOKEN,fetchFn:async(url,options)=>{
			if(url.hostname==='api.github.com'){
				if(url.pathname==='/repos/'+repo)return Response.json({full_name:repo,default_branch:'main'});
				assert.ok(['/repos/'+repo+'/pulls/'+pr,'/repos/'+repo+'/git/ref/heads/main'].includes(url.pathname));
				return globalThis.fetch(url);
			}
			assert.equal(url.origin,'http://brain.invalid');
			if(url.pathname==='/api/brain/tasks/'+id)return Response.json(task);
			assert.deepEqual(Object.fromEntries(url.searchParams),{repo,pr:String(pr),base,head});
			if(url.pathname==='/api/brain/internal/coding-merge/candidate/authority'){
				return Response.json({verdict:'pass',task_id:id,repo,pr,base,head,authority:null});
			}
			assert.equal(url.pathname,'/api/brain/internal/coding-merge/candidate/independent');
			assert.equal(options.method,'POST');
			const saved=await api(options.method,JSON.parse(options.body));
			return Response.json(saved.body,{status:saved.status});
		}};
	const ledger=createPotetoQaLedger(external);
	const deps={...ledger,signingKey:privateKey,runRevision};
	if(mode!=='旧版')deps.directCli={entry:'count.cjs',image:image||'sha256:'+hash('node'),runSession};
	if(mode==='旧拒绝')result.coding_pathway_qa_failure={exit_code:88};
	if(mode==='原单未决'){
		acceptance.push('合并后读回');
		pin.criteria_sha256=hash(JSON.stringify(acceptance));
		result.coding_pathway_stage_verification.pending_criteria=acceptance.slice(1);
	}
	const job={pin,stdin,qaActor:mode==='自验'?actor:qaActor,afterMerge:mode==='未决'?[criterion]:[]};
	if(mode==='写入前拒绝'){
		const pending=await issuePotetoQa(job,{...deps,writeProof:async()=>true});
		const verified=readIndependentE2E({...task,result:{...result,independent_e2e:pending}},pin,publicKey);
		assert.equal(verified.verdict,'PASS+NOTES');
		assert.equal(verified.qa_run_id,pin.run_id);
		assert.equal(threads.length,1);
		await checkRejectedBeforeWrite(pending);
		return;
	}
	const alternatives=[];
	if(mode==='单会话'){
		for(const directCli of [deps.directCli,undefined]){
			const other=await issuePotetoQa({...job,pin:{...pin,run_id:randomUUID()}},{...deps,directCli,writeProof:async()=>true});
			assert.ok(readIndependentE2E({...task,result:{...result,independent_e2e:other}},pin,publicKey));
			alternatives.push(other);
		}
		calls.length=threads.length=0;
	}
	// 额外覆盖线上受管入口对驱动的选择。直连模式不应再启动旧的两个判定会话。
	const managed=mode==='受管入口'||mode==='受保护重验';
	let failure;
	if(mode==='受保护重验'){
		const contract=require('../../../packages/brain/scripts/fleet-worker/qa-author-contract.cjs');
		const seed=[id,null,actor,repo,pr,base,head,pin.criteria_sha256];
		failure={code:'CODING_MERGE_INDEPENDENT_RUN_FAILED',repo,pr,head,base,development_run_id:null,
			run_id:contract.qaRunId([...seed,'11']),criteria_sha256:pin.criteria_sha256,exit_code:1,retry:'11'};
		const stale=await issuePotetoQa(job,{...deps,writeProof:async()=>true});
		calls.length=threads.length=0;
		result.coding_pathway_qa_failure=structuredClone(failure);
		assert.equal((await api('POST',{independent_e2e:stale})).status,409);
		pin.run_id=contract.qaRunId([...seed,'12']);
	}
	const issued=managed ? runManagedPotetoQa(job,{
		ledger:external, signingKey:privateKey, readManifest:repo=>({repo,image:deps.directCli.image}),runSession,
		codex:{actor:qaActor,scratchRoot:repoDir,model:'offline',codexBin:process.execPath,
			codexAuth:{mode:'subscription',home:repoDir},
			readIsolatedEvidence:async()=>assert.fail('无 F1 的直连不应启动旧探针')}
	}) : issuePotetoQa(job,deps);
	if(!managed&&!['旧版','单会话'].includes(mode)) {
		const errors={
			'自验':'poteto_qa_actor_not_independent','漂移':'poteto_qa_candidate_unverified',
			'命令失败':'direct_qa_failed','原单未决':'poteto_qa_direct_scope_invalid',
			'失败':'direct_qa_failed','缺证':'direct_qa_tool_unconfirmed',
			'未决':'poteto_qa_pending_not_approved','旧拒绝':'direct_qa_ineligible',
		};
		await assert.rejects(issued,{message:errors[mode]});
		assert.equal(result.independent_e2e,undefined);
		if(mode==='旧拒绝')assert.deepEqual(result.coding_pathway_qa_failure,{exit_code:88});
		if(mode==='原单未决')assert.equal(calls.length,0);
		if(mode==='命令失败')assert.deepEqual(calls,[[base,stdin,'3'],[head,stdin,'2']]);
		assert.deepEqual(writes,[]);
		return;
	}
	const envelope=await issued;
	if(failure){
		assert.deepEqual(result.coding_pathway_qa_failure,failure);
		result.coding_pathway_qa_failure.run_id=randomUUID();
		assert.equal((await api('GET')).status,409);
		result.coding_pathway_qa_failure=failure;
	}
	assert.deepEqual(calls,[[base,stdin,'3'],[head,stdin,'2']]);
	assert.equal(writes.length,1);
	const read=await api('GET');
	assert.equal(read.status,200);
	assert.deepEqual(read.body.independent,writes[0]);
	// 同一条原单经正式读接口应得到本次模型的原始结论，包括备注状态。
	assert.equal(read.body.independent.verdict,mode==='旧版'?'PASS':'PASS+NOTES');
	assert.deepEqual(read.body.independent,{qa_run_id:pin.run_id,qa_actor:qaActor,base,head,
		verdict:mode==='旧版'?'PASS':'PASS+NOTES',pending_criteria:[]});
	assert.equal(threads.length,mode==='旧版'?2:1,'同会话实跑应只创建一条独立线程');
	assert.equal(new Set(threads).size,mode==='旧版'?2:1);
	if(mode==='旧版'){
		// 真实测试密钥下签名有效，但旧版必须有两条独立线程。
		const claims=JSON.parse(Buffer.from(envelope.body,'base64url'));
		assert.notEqual(claims.codex.head.thread_id,claims.codex.base.thread_id);
		claims.codex.head.thread_id=claims.codex.base.thread_id;
		const bytes=Buffer.from(JSON.stringify(claims));
		const crypto=require('node:crypto');
		const sig=crypto.sign(null,bytes,privateKey);
		assert.ok(crypto.verify(null,bytes,publicKey,sig));
		const invalid={body:bytes.toString('base64url'),signature:sig.toString('base64url')};
		const source={...task,result:{...result,independent_e2e:invalid}};
		assert.equal(readIndependentE2E(source,pin,publicKey),null);
		assert.deepEqual(result.independent_e2e,envelope);
	}
	if(mode==='单会话'||managed){
		const claims=JSON.parse(Buffer.from(envelope.body,'base64url'));
		const {session,answer,pair}=observed;
		assert.equal(claims.thread_id,threads[0]);
		assert.equal(claims.events_sha256,hash(session.stdout));
		assert.equal(claims.digest,hash(JSON.stringify(pair)));
		assert.equal(claims.qa_run_id,pair.runId);
		assert.equal(claims.verdict,answer.verdict);
		assert.equal(claims.notes,hash(answer.notes));
		assert.equal(read.body.independent.verdict,answer.verdict);
		const fingerprint=hash(JSON.stringify([pair.operation,pair.image]));
		for(const which of ['base','head']){
			const row=pair[which];
			assert.deepEqual(claims[which],{revision:row.revision,code:0,input_sha256:fingerprint,
				output_sha256:hash(JSON.stringify([row.stdout,row.stderr]))});
		}
		// 两份都先在干净任务上验签成功，再验证迟到时不能覆盖原件。
		for(const other of alternatives){
			const retry=await api('POST',{independent_e2e:other});
			assert.equal(retry.status,409);
			assert.equal(retry.body.code,'CODING_MERGE_INDEPENDENT_UNVERIFIED');
			const readBack=await api('GET');
			assert.equal(readBack.status,200);
			assert.deepEqual(readBack.body.independent,writes[0]);
			assert.equal(writes.length,1);
			assert.deepEqual(result.independent_e2e,envelope);
		}
		live='d'.repeat(40);
		for (const response of [await api('POST',{independent_e2e:envelope}),await api('GET')]) {
			assert.equal(response.status,409);
			assert.equal(response.body.code,'CODING_MERGE_GITHUB_MISMATCH');
		}
		assert.equal(writes.length,1);
		assert.deepEqual(result.independent_e2e,envelope);
		live=base;
		assert.deepEqual((await api('GET')).body.independent,writes[0]);
	}
	result.independent_e2e={...envelope,body:Buffer.from('{}').toString('base64url')};
	assert.equal(readIndependentE2E(task,pin,publicKey),null);
}
const modes=['旧版','单会话','受管入口','自验','漂移','失败','命令失败','原单未决','缺证','未决','旧拒绝','写入前拒绝','受保护重验'];
const repoDir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'qa-dual-'));
try {
	const revisions=setupRepository(repoDir);
	for (const mode of modes) {
		await exercise(mode,repoDir,revisions);
		console.log('核验通过',mode);
	}
} finally {
	if(repoDir)fs.rmSync(repoDir,{recursive:true,force:true});
}
})().catch(error=>{console.error(error);process.exitCode=1;});

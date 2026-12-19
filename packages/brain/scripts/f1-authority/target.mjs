import fs from 'node:fs/promises';
import pg from 'pg';
import {execFileSync} from 'node:child_process';
import express from 'express';
import {createPublicKey} from 'node:crypto';
import {createCodingMergeGateRouter} from '../../src/routes/coding-merge-gate.js';
const config=JSON.parse(await fs.readFile(process.argv[2],'utf8'));
if(!/^f1_[a-f0-9]+$/.test(config.schema))throw Error('F1_TARGET_SCHEMA_INVALID');
const pool=new pg.Pool({connectionString:config.connectionString,options:'-c search_path='+config.schema+',public',max:3});
const app=express();app.use(express.json());
app.use('/api/brain/internal/coding-merge',createCodingMergeGateRouter({pool,independentPublicKey:createPublicKey(config.publicKey),verifyPull:async(identity,base)=>{
 const git=(...args)=>execFileSync('/usr/bin/git',['-C',config.source,...args],{encoding:'utf8'}).trim();
 return identity.repo==='perfectuser21/cecelia'&&identity.pr===41&&identity.head===git('rev-parse','HEAD')&&base===git('rev-parse','HEAD^');
},f1SourceOptions:{scratch_repository:config.source},readCandidateImpact:async(_db,identity)=>{
 const changed=execFileSync('/usr/bin/git',['-C',config.source,'diff','--name-only',identity.base,identity.head],{encoding:'utf8'}).trim().split('\n').filter(Boolean);
 return {required:changed.some(file=>file.startsWith('packages/brain/')),provenance:{kind:'isolated_real_git_diff',base_revision:identity.base,head_revision:identity.head,changed_files:changed}};
}}));
const server=app.listen(0,'127.0.0.1',()=>process.send({port:server.address().port}));
process.once('SIGTERM',()=>server.close(async()=>{await pool.end();process.exit(0);}));

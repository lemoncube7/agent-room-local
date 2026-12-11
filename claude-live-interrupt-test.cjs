'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ar-claude-interrupt-'));
const fake=path.join(dir,'fake.cjs'),log=path.join(dir,'events.jsonl'),inbox=path.join(dir,'turn.inbox');
fs.writeFileSync(fake,`
const fs=require('fs');let b='';const out=o=>process.stdout.write(JSON.stringify(o)+'\\n');
process.stdin.on('data',c=>{b+=c;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);if(!l)continue;const e=JSON.parse(l);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(e)+'\\n');
if(e.type==='control_request'&&e.request?.subtype==='interrupt'){out({type:'control_response',response:{request_id:e.request_id,subtype:'success'}});out({type:'result',session_id:'session',is_error:true,subtype:'error_during_execution'});}
else if(e.type==='user'&&e.message.content[0].text.includes('Agent Room live message'))out({type:'result',session_id:'session',is_error:false,result:'redirected'});
else if(e.type==='user')out({type:'system',subtype:'init',session_id:'session'});
}});`);
fs.writeFileSync(inbox,'');
const host=require('./managed-codex.cjs')._createStreamHost('claude',process.execPath,[fake],[],dir,null,true);
(async()=>{try{
 const turn=host.runTurn('original',{inboxFile:inbox,idleTimeoutMs:5000,idleGraceMs:1000});
 await new Promise(r=>setTimeout(r,600));
 fs.appendFileSync(inbox,JSON.stringify('[Agent Room live message, received while you are working]\nMessage from 나 in the room:\nstop')+'\n');
 const result=await turn;assert.equal(result.reply,'redirected');
 const events=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);
 assert.equal(events[1].request.subtype,'interrupt');assert.equal(events[2].type,'user');
 console.log('Passed: Claude live user instruction interrupts before delivery and receives the replacement answer.');
}finally{host.close();await new Promise(r=>setTimeout(r,400));fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});}})().catch(e=>{console.error(e);process.exitCode=1;});

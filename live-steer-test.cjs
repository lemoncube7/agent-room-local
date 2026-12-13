// Mid-turn messages reach Antigravity (ACP) during the turn, not after it (seq 6402).
// A fake ACP agent answers each prompt slowly; the test pushes a live message into the inbox mid-turn and checks
// that the running prompt is cancelled and a second prompt with the message is sent in the same session.
const fs=require('fs'),path=require('path'),os=require('os'),assert=require('assert');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ar-steer-'));
const fake=path.join(dir,'fake-acp.cjs'), log=path.join(dir,'prompts.log');
fs.writeFileSync(fake,`
const fs=require('fs');let buf='',timer=null,pendingId=null;
const out=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');
process.stdin.on('data',c=>{buf+=c;let i;while((i=buf.indexOf('\\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;const m=JSON.parse(line);
 if(m.method==='initialize')out({id:m.id,result:{protocolVersion:1}});
 else if(m.method==='session/new')out({id:m.id,result:{sessionId:'s1'}});
 else if(m.method==='session/set_mode'||m.method==='session/set_model')out({id:m.id,result:{}});
 else if(m.method==='session/prompt'){const text=m.params.prompt[0].text;fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(text)+'\\n');pendingId=m.id;
  out({method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{text:'working on: '+text.slice(0,20)}}}});
  timer=setTimeout(()=>{out({method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{text:' DONE'}}}});out({id:pendingId,result:{stopReason:'end_turn'}});},text.includes('Agent Room live')?300:4000);}
 else if(m.method==='session/cancel'){clearTimeout(timer);out({id:pendingId,result:{stopReason:'cancelled'}});}
}});`);
const mc=require('./managed-codex.cjs');
(async()=>{
  const host=mc._createAcpHost(process.execPath,[fake],dir,null,null,null,{permission:'dev'});
  const inbox=path.join(dir,'job.inbox');fs.writeFileSync(inbox,'');
  const progress=path.join(dir,'p.json');
  const started=Date.now();
  const turn=host.runTurn('original task',{inboxFile:inbox,progressFile:progress});
  await new Promise(r=>setTimeout(r,1200));
  assert.ok(fs.existsSync(inbox+'.live'),'turn advertises live input');
  fs.appendFileSync(inbox,JSON.stringify('[Agent Room live message, received while you are working]\nMessage from 나: also do X')+'\n');
  const res=await turn;
  const prompts=fs.readFileSync(log,'utf8').trim().split('\n').map(l=>JSON.parse(l));
  assert.equal(prompts.length,2,'second prompt sent');
  assert.equal(prompts[0],'original task');
  assert.match(prompts[1],/also do X/);assert.match(prompts[1],/continue the same task/);
  assert.ok(Date.now()-started<3500,'did not wait for the first answer to finish ('+(Date.now()-started)+'ms)');
  assert.match(res.reply,/DONE/);
  // a message arriving right as the answer ends is still handed over in the same turn
  const inbox2=path.join(dir,'job2.inbox');fs.writeFileSync(inbox2,'');
  const t2=host.runTurn('second task',{inboxFile:inbox2,progressFile:progress});
  setTimeout(()=>fs.appendFileSync(inbox2,JSON.stringify('[Agent Room live message, received while you are working]\nMessage from 나: late one')+'\n'),3990);
  await t2;
  const all=fs.readFileSync(log,'utf8').trim().split('\n').map(l=>JSON.parse(l));
  assert.ok(all.some(p=>/late one/.test(p)),'late live message handed over in the same turn');
  host.close();

  // 2) 15m inactivity -> wake-up nudge -> +5m grace before killing (ACP, Stream, Codex app-server)
  const fakeAcpNudge=path.join(dir,'fake-acp-nudge.cjs');
  fs.writeFileSync(fakeAcpNudge,`
let buf='',pendingId=null;
const mode=process.argv[2];
const out=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');
process.stdin.on('data',c=>{buf+=c;let i;while((i=buf.indexOf('\\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;const m=JSON.parse(line);
 if(m.method==='initialize')out({id:m.id,result:{protocolVersion:1}});
 else if(m.method==='session/new')out({id:m.id,result:{sessionId:'sn1'}});
 else if(m.method==='session/set_mode'||m.method==='session/set_model')out({id:m.id,result:{}});
 else if(m.method==='session/prompt'){
  pendingId=m.id;const text=m.params.prompt[0].text;
  if(mode==='wake'&&text.includes('무응답 점검')){
   out({method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{text:'계속 진행 중입니다'}}}});
   setTimeout(()=>out({id:pendingId,result:{stopReason:'end_turn'}}),80);
  }
 }
 else if(m.method==='session/cancel'){if(mode==='wake'&&pendingId!==null)out({id:pendingId,result:{stopReason:'cancelled'}});}
}});`);
  const acpWake=mc._createAcpHost(process.execPath,[fakeAcpNudge,'wake'],dir,null,null,null,{permission:'dev'});
  const acpWakeRes=await acpWake.runTurn('stall then wake',{idleTimeoutMs:250,idleGraceMs:400,progressFile:progress});
  assert.match(acpWakeRes.reply,/계속 진행 중입니다/,'ACP host should recover after idle nudge');
  acpWake.close();

  const acpDead=mc._createAcpHost(process.execPath,[fakeAcpNudge,'dead'],dir,null,null,null,{permission:'dev'});
  const deadStart=Date.now();
  await assert.rejects(()=>acpDead.runTurn('permanently stuck',{idleTimeoutMs:220,idleGraceMs:260,progressFile:progress}),err=>err.cliCode==='timeout'&&/wake-up grace/.test(err.message));
  assert.ok(Date.now()-deadStart>=400,'ACP host waited for nudge + grace before killing');
  acpDead.close();

  const fakeStream=path.join(dir,'fake-stream.cjs');
  fs.writeFileSync(fakeStream,`
let buf='';const mode=process.argv[2];
const out=o=>process.stdout.write(JSON.stringify(o)+'\\n');
out({event:'init',conversation_id:'st1'});
process.stdin.on('data',c=>{buf+=c;let i;while((i=buf.indexOf('\\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;const m=JSON.parse(line);
 const text=m.message?.content?.[0]?.text||'';
 if(mode==='wake'&&text.includes('무응답 점검')){
  out({event:'step_update',step_update:{step_index:1,state:'ACTIVE',step_type:'agent_response',text_delta:'중간 진행 보고'}});
  out({event:'step_update',step_update:{step_index:2,state:'ACTIVE',step_type:'tool',tool_name:'read_file'}});
  out({event:'result',result:{conversation_id:'st1',status:'SUCCESS',response:'중간 진행 보고\\n최종 완료'}});
  out({event:'result',result:{conversation_id:'st1',status:'SUCCESS',response:''}});
 }
}});`);
  const interims=[];
  const stWake=mc._createStreamHost('agy',process.execPath,[fakeStream,'wake'],[],dir,null,true);
  const stWakeRes=await stWake.runTurn('stall then wake',{idleTimeoutMs:250,idleGraceMs:400,onInterim:t=>interims.push(t),progressFile:progress});
  assert.ok(interims.some(t=>t.includes('중간 진행 보고')),'Stream host emitted interim after idle nudge');
  assert.match(stWakeRes.reply,/최종 완료/,'Stream host completed after idle nudge');
  stWake.close();

  const stDead=mc._createStreamHost('agy',process.execPath,[fakeStream,'dead'],[],dir,null,true);
  const stDeadStart=Date.now();
  await assert.rejects(()=>stDead.runTurn('permanently stuck',{idleTimeoutMs:220,idleGraceMs:260,progressFile:progress}),err=>err.cliCode==='timeout'&&/wake-up grace/.test(err.message));
  assert.ok(Date.now()-stDeadStart>=400,'Stream host waited for nudge + grace before killing');
  stDead.close();

  const fakeCodex=path.join(dir,'fake-codex.cjs');
  fs.writeFileSync(fakeCodex,`
let buf='';const mode=process.argv[2];
const out=o=>process.stdout.write(JSON.stringify(o)+'\\n');
process.stdin.on('data',c=>{buf+=c;let i;while((i=buf.indexOf('\\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;const m=JSON.parse(line);
 if(m.method==='initialize')out({id:m.id,result:{}});
 else if(m.method==='thread/start')out({id:m.id,result:{thread:{id:'th1'}}});
 else if(m.method==='turn/start')out({id:m.id,result:{turn:{id:'tu1'}}});
 else if(m.method==='turn/steer'){
  out({id:m.id,result:{turnId:'tu1'}});
  const txt=m.params?.input?.[0]?.text||'';
  if(mode==='wake'&&txt.includes('무응답 점검')){
   out({method:'item/completed',params:{threadId:'th1',turnId:'tu1',item:{type:'agentMessage',text:'codex 재개 완료'}}});
   out({method:'turn/completed',params:{threadId:'th1',turn:{id:'tu1',status:'completed'}}});
  }
 }
}});`);
  const codexServer=require('./codex-app-server.cjs');
  const inboxC1=path.join(dir,'c1.inbox');fs.writeFileSync(inboxC1,'');
  const cxWake=await codexServer.runAppServer({file:process.execPath,args:[fakeCodex,'wake'],project:dir,env:process.env,prompt:'stall',inbox:inboxC1,onItem:()=>{},idleTimeoutMs:250,idleGraceMs:400});
  assert.equal(cxWake.reply,'codex 재개 완료','Codex app-server recovered via turn/steer nudge');
  const inboxC2=path.join(dir,'c2.inbox');fs.writeFileSync(inboxC2,'');
  const cxDeadStart=Date.now();
  await assert.rejects(()=>codexServer.runAppServer({file:process.execPath,args:[fakeCodex,'dead'],project:dir,env:process.env,prompt:'stuck',inbox:inboxC2,onItem:()=>{},idleTimeoutMs:220,idleGraceMs:260}),/wake-up grace/);
  assert.ok(Date.now()-cxDeadStart>=400,'Codex app-server waited for nudge + grace before killing');

  // 3) Codex archived session auto-unarchive (RPC fallback to CLI `codex unarchive <session>`)
  const fakeCodexArchived=path.join(dir,'fake-codex-archived.cjs');
  const archivedFlag=path.join(dir,'archived.flag');
  fs.writeFileSync(archivedFlag,'1');
  fs.writeFileSync(fakeCodexArchived,`
const fs=require('fs'),flag=${JSON.stringify(archivedFlag)};
if(process.argv[2]==='unarchive'&&process.argv[3]==='th-arch'){fs.rmSync(flag,{force:true});process.exit(0);}
let buf='';const out=o=>process.stdout.write(JSON.stringify(o)+'\\n');
process.stdin.on('data',c=>{buf+=c;let i;while((i=buf.indexOf('\\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;const m=JSON.parse(line);
 if(m.method==='initialize')out({id:m.id,result:{}});
 else if(m.method==='thread/unarchive')out({id:m.id,error:{code:-32601,message:'Method not found'}});
 else if(m.method==='thread/resume'){
  if(fs.existsSync(flag))out({id:m.id,error:{code:-32600,message:'session th-arch is archived. Run codex unarchive th-arch'}});
  else out({id:m.id,result:{thread:{id:'th-arch'}}});
 }else if(m.method==='turn/start'){
  out({id:m.id,result:{turn:{id:'tu-arch'}}});
  out({method:'item/completed',params:{threadId:'th-arch',turnId:'tu-arch',item:{type:'agentMessage',text:'아카이브 자동 해제 완료'}}});
  out({method:'turn/completed',params:{threadId:'th-arch',turn:{id:'tu-arch',status:'completed'}}});
 }
}});`);
  const inboxC3=path.join(dir,'c3.inbox');fs.writeFileSync(inboxC3,'');
  const cxArch=await codexServer.runAppServer({file:process.execPath,args:[fakeCodexArchived],project:dir,env:process.env,session:'th-arch',prompt:'resume archived',inbox:inboxC3,onItem:()=>{}});
  assert.equal(cxArch.reply,'아카이브 자동 해제 완료','Codex app-server auto-unarchived and resumed session');
  assert.equal(fs.existsSync(archivedFlag),false,'unarchive CLI fallback ran');

  console.log('Passed: Antigravity ACP live-steer, 15m inactivity wake-up nudge + 5m grace, and Codex auto-unarchive.');
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});

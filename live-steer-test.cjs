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
  console.log('Passed: Antigravity ACP turns pause and resume with live messages (mid-turn and at the end).');
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});

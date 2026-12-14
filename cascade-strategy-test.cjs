'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Quota-aware cascade regression test (seq 7418·7457):
// 1. Objective execution failure escalates ONCE to a stronger/idle agent in a DIFFERENT quota pool (never same pool).
// 2. If the escalated agent also fails, it does NOT escalate a second time (strict 1-escalation cap).
// 3. Disabling appSettings.quotaCascade stops automatic escalation.
// 4. Cross-review 2nd rejection escalates ONCE to a 3rd-pool agent when available.
// 5. Cascade tokens are recorded under phase='cascade' and linked to the original user request root.
const assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-cascade-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home','docs/architecture','proj'])fs.mkdirSync(path.join(root,dir),{recursive:true});
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath,agy:process.execPath}));
fs.writeFileSync(path.join(root,'local/settings.json'),JSON.stringify({agentHosts:false}));
const proj=path.join(root,'proj');
const git=(...args)=>execFileSync('git',args,{cwd:proj,windowsHide:true,stdio:'pipe'});
git('init','-q');git('config','user.email','t@example.com');git('config','user.name','t');git('config','core.autocrlf','false');
fs.writeFileSync(path.join(proj,'a.txt'),'start\n');git('add','.');git('commit','-qm','base','--date','2000-01-01T00:00:00');
execFileSync('git',['commit','--amend','-qm','base','--no-edit'],{cwd:proj,env:{...process.env,GIT_COMMITTER_DATE:'2000-01-01T00:00:00'},windowsHide:true,stdio:'pipe'});

fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
const {spawn}=require('node:child_process');
const fs=require('node:fs'),path=require('node:path');
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});
exports.discoverModels=async()=>[];
exports.cliCommand=()=>null;
function mcp(options,calls){
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[options.roomBridge,'room'],{env:{...process.env,AGENT_ROOM_TURN:options.roomToolToken},stdio:['pipe','pipe','inherit'],windowsHide:true});
    let buf='',id=0;const waiting=new Map();
    child.stdout.on('data',c=>{buf+=c;for(let i=buf.indexOf('\\n');i>=0;i=buf.indexOf('\\n')){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;const m=JSON.parse(line);waiting.get(m.id)?.(m);}});
    const rpc=(method,params)=>new Promise(r=>{const n=++id;waiting.set(n,r);child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:n,method,params})+'\\n');});
    (async()=>{
      await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'mock',version:'1'}});
      for(const [name,args] of calls)await rpc('tools/call',{name,arguments:args});
      child.stdin.end();resolve();
    })().catch(reject);
  });
}
exports.runCodex=async(project,prompt,session,provider,model,effort,options={})=>{
  const p=String(prompt), idx=p.lastIndexOf('Current request (seq'), cur=idx>=0?p.slice(idx):p;
  fs.appendFileSync(path.join(${JSON.stringify(root)},'calls.jsonl'),JSON.stringify({provider,model,rank:Boolean(options.rank),cur:cur.slice(0,180)})+'\\n');
  if(options.rank){
    if(p.includes('CASCADE-FAIL-OK')||p.includes('CASCADE-DOUBLE-FAIL')||p.includes('CASCADE-OFF')||p.includes('CASCADE-REVIEW')){
      return {id:'judge',reply:JSON.stringify({ranks:[
        {name:'수소',rank:1,instruction:''},{name:'네온',rank:0,instruction:''},{name:'솔',rank:0,instruction:''},{name:'오퍼스',rank:0,instruction:''}
      ],coordinate:false,coordinateMode:'work',opinionsFirst:false,direct:[],wrapUp:false,workItems:[]}),usage:{turns:1,inputTokens:50,outputTokens:20,costUsd:0}};
    }
    return {id:'judge',reply:JSON.stringify({ranks:[],coordinate:false}),usage:{turns:1,inputTokens:10,outputTokens:10,costUsd:0}};
  }
  if(cur.includes('CASCADE-FAIL-OK')){
    if(provider==='agy')throw Object.assign(Error('mock agy failure'),{cliCode:'cli_error'});
    return {id:session||'t-'+provider,reply:'승급 완료 by '+provider+'/'+model,usage:{turns:1,inputTokens:300,outputTokens:120,costUsd:0}};
  }
  if(cur.includes('CASCADE-DOUBLE-FAIL')){
    throw Object.assign(Error('mock fail '+provider),{cliCode:'cli_error'});
  }
  if(cur.includes('CASCADE-OFF')){
    throw Object.assign(Error('mock fail off'),{cliCode:'cli_error'});
  }
  if(cur.includes('교차 검토 요청')){
    await mcp(options,[['review_verdict',{pass:false,notes:'심각한 결함 남음'}]]);
    return {id:session||'t-rev',reply:'반려함',usage:{turns:1,inputTokens:80,outputTokens:30,costUsd:0}};
  }
  if(cur.includes('한도 인식 자동 승급')&&cur.includes('CASCADE-REVIEW')){
    await mcp(options,[['close_work',{report:'승급 모델이 수정 완료'}]]);
    return {id:session||'t-esc',reply:'승급 해결 완료',usage:{turns:1,inputTokens:200,outputTokens:90,costUsd:0}};
  }
  if(cur.includes('교차 검토 반려')){
    await mcp(options,[['close_work',{report:'재시도 보고'}]]);
    return {id:session||'t-agy',reply:'수정 시도',usage:{turns:1,inputTokens:100,outputTokens:40,costUsd:0}};
  }
  if(cur.includes('CASCADE-REVIEW')){
    fs.writeFileSync(path.join(${JSON.stringify(proj)},'a.txt'),Array.from({length:40},(_,i)=>'row '+i).join('\\n')+'\\n');
    await mcp(options,[['checklist',{items:['코딩: 기능 구현']}],['check_item',{n:1,state:'done',evidence:'단위 시험'}],['close_work',{report:'초안 완료'}]]);
    return {id:session||'t-agy',reply:'초안 완료',usage:{turns:1,inputTokens:120,outputTokens:50,costUsd:0}};
  }
  return {id:session||'t',reply:'ok',usage:{turns:1,inputTokens:10,outputTokens:10,costUsd:0}};
};
`);

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home')};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,db,errors='';
async function until(check,label,ms=25000){
  const end=Date.now()+ms;
  while(Date.now()<end){const v=await check();if(v)return v;await sleep(200);}
  throw Error('Timed out: '+label+'\n'+errors.slice(-2000));
}
async function control(body){
  const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
  const res=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});
  const data=await res.json();
  assert.equal(res.status,200,JSON.stringify(data));
  return data;
}
const state=async()=>(await fetch(config.url+'/state',{headers:{Authorization:'Bearer '+config.token}})).json();

async function main(){
  try{
    hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
    hub.stderr.on('data',c=>errors+=c);
    config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json');
    db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
    const before=new Set((await state()).rooms.map(r=>r.id));
    await control({action:'create',name:'cascade-test'});
    const room=(await state()).rooms.find(r=>!before.has(r.id)).id;
    await control({action:'room_ranking',room,mode:'ranking',enabled:true});
    const add=(name,provider,model)=>{
      const id=randomUUID();
      db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,?,'approved')").run(id,room,name);
      db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,?,?,?,'dev')").run(id,proj,provider,model,'th-'+name);
      return id;
    };
    const hydrogen=add('수소','agy','gemini-4-hydrogen-high'); // agy:gemini tier 0
    const neon=add('네온','agy','gemini-4-neon-high');         // agy:gemini tier 1 (same pool as 수소!)
    const sol=add('솔','codex','gpt-6.2-sol');                 // codex tier 1
    const opus=add('오퍼스','claude','opus');                  // claude tier 2 (strongest, different pool)

    // 1) Execution failure on 수소 (agy:gemini) must skip 네온 (same pool!) and escalate once to 오퍼스 (tier 2, claude pool)
    await control({action:'user_message',room,text:'CASCADE-FAIL-OK'});
    const req1=db.prepare("SELECT seq FROM messages WHERE room=? AND body='CASCADE-FAIL-OK'").get(room).seq;
    const escReply=await until(()=>db.prepare("SELECT author,body FROM messages WHERE room=? AND relay_root=? AND body LIKE '승급 완료%'").get(room,req1),'escalated reply');
    assert.equal(escReply.author,opus,'must escalate to stronger tier in a DIFFERENT quota pool (skipping same-pool 네온)');
    const escRow=db.prepare('SELECT * FROM cascade_escalations WHERE root=?').get(req1);
    assert.equal(escRow.from_member,hydrogen);
    assert.equal(escRow.to_member,opus);
    assert.notEqual(escRow.from_pool,escRow.to_pool,'must never escalate within the same quota pool');
    const metrics=await control({action:'usage_metrics',room,seq:req1});
    assert.ok(metrics.phases.some(p=>p.phase==='cascade'&&p.measured>=1),'cascade phase tokens recorded under original request root');

    // 2) Double failure: must escalate at most ONCE (no ping-pong loop!)
    await control({action:'user_message',room,text:'CASCADE-DOUBLE-FAIL'});
    const req2=db.prepare("SELECT seq FROM messages WHERE room=? AND body='CASCADE-DOUBLE-FAIL'").get(room).seq;
    await until(()=>db.prepare('SELECT 1 FROM cascade_escalations WHERE root=?').get(req2),'single escalation recorded');
    await sleep(1500);
    const escMsgs=db.prepare("SELECT seq FROM messages WHERE room=? AND request LIKE ?").all(room,'unit-cascade:'+req2+':%');
    assert.equal(escMsgs.length,1,'must never escalate more than once per request');

    // 3) Cross-review 2nd rejection escalates once to 3rd-pool agent (수소 author, 솔 reviewer -> 오퍼스 escalated!)
    // Pause 오퍼스 first? No, keep 오퍼스 active and verify reviewer picks 솔 or 오퍼스 and 2nd rejection escalates to the other pool!
    await control({action:'user_message',room,text:'CASCADE-REVIEW'});
    const req3=db.prepare("SELECT seq FROM messages WHERE room=? AND body='CASCADE-REVIEW'").get(room).seq;
    const esc3=await until(()=>db.prepare('SELECT * FROM cascade_escalations WHERE root=?').get(req3),'review rejection escalation',25000);
    assert.equal(esc3.reason,'review_rejected');
    assert.notEqual(esc3.from_pool,esc3.to_pool);
    await until(()=>db.prepare("SELECT body FROM messages WHERE room=? AND relay_root=? AND body='승급 해결 완료'").get(room,req3),'escalated fix reply',25000);

    // 4) Turning quotaCascade OFF stops automatic escalation
    await control({action:'set_app_setting',key:'quotaCascade',value:false});
    await control({action:'user_message',room,text:'CASCADE-OFF'});
    const req4=db.prepare("SELECT seq FROM messages WHERE room=? AND body='CASCADE-OFF'").get(room).seq;
    await until(()=>db.prepare("SELECT state FROM deliveries WHERE seq=? AND member=?").get(req4,hydrogen)?.state==='failed','failed without cascade');
    await sleep(1000);
    assert.equal(db.prepare('SELECT 1 FROM cascade_escalations WHERE root=?').get(req4),undefined,'no escalation when quotaCascade is off');

    console.log('Passed: quota-aware cascade (different-pool escalation, 1-escalation cap, review-rejection escalation, usage accounting, and setting toggle).');
  }finally{
    try{db?.close();}catch{}
    if(hub&&hub.exitCode===null){const closed=once(hub,'exit');hub.kill();await closed;}
    await sleep(400);
    try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// compact_session (작업 #160): 호출한 턴이 정상 종료된 뒤에만 Claude 세션에 /compact를 한 번 돌린다.
// 턴 중에는 돌리지 않고, Claude가 아니면 거절, 이미 예약됐으면 중복 실행 없음, 실패해도 세션(스레드)은 그대로이고 방에 기록이 남는다.
// 실제 claude 대신 AGENT_ROOM_COMPACT_CMD로 가짜 실행기를 넣는다.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-compact-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home','docs/architecture'])fs.mkdirSync(path.join(root,dir),{recursive:true});
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath,agy:process.execPath}));
fs.writeFileSync(path.join(root,'local/settings.json'),JSON.stringify({agentHosts:false}));
const compactLog=path.join(root,'compact.log'),turnLog=path.join(root,'turn.log');
fs.writeFileSync(path.join(root,'fake-compact.cjs'),`
const fs=require('fs');
fs.appendFileSync(${JSON.stringify(compactLog)},JSON.stringify({at:Date.now(),args:process.argv.slice(2)})+'\\n');
if(fs.existsSync(${JSON.stringify(path.join(root,'compact-fail'))})){console.error('boom');process.exit(1);}
console.log('Compacted 9,000 -> 1,200 tokens');
`);
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
const fs=require('fs'),path=require('path'),crypto=require('crypto');
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});exports.discoverModels=async()=>[];exports.cliCommand=()=>null;
exports.runCodex=async(project,prompt,session,provider)=>{
  const p=String(prompt),cur=p.slice(p.lastIndexOf('Current request (seq'));
  const m=/COMPACT-GO (\\S+)/.exec(cur);
  if(m){
    const dir=${JSON.stringify(root)},cfg=JSON.parse(fs.readFileSync(path.join(dir,'local/hub.json'),'utf8')),key=fs.readFileSync(path.join(dir,'local/room-tool-key'),'utf8').trim();
    const turn=m[1]+'.'+crypto.createHmac('sha256',key).update(m[1]).digest('hex').slice(0,40);
    const call=async()=>(await fetch(cfg.url+'/tool',{method:'POST',headers:{Authorization:'Bearer '+cfg.token,'Content-Type':'application/json'},body:JSON.stringify({action:'room_tool',turn,name:'compact_session',args:{}})})).json();
    const first=await call(),second=await call();
    await new Promise(r=>setTimeout(r,1200));
    const ranDuringTurn=fs.existsSync(${JSON.stringify(compactLog)});
    fs.appendFileSync(${JSON.stringify(turnLog)},JSON.stringify({member:m[1],provider,first,second,ranDuringTurn,end:Date.now()})+'\\n');
  }
  return {id:session||'t',reply:'네 '+Math.random().toString(36).slice(2,8)};
};`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home'),AGENT_ROOM_COMPACT_CMD:path.join(root,'fake-compact.cjs')};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,db,errors='';
async function until(check,label,ms=30000){const end=Date.now()+ms;while(Date.now()<end){const v=await check();if(v)return v;await sleep(200);}throw Error('Timed out: '+label+'\n'+errors.slice(-2000));}
async function control(body){
  const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
  const r=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});
  const data=await r.json().catch(()=>({}));assert.equal(r.status,200,JSON.stringify(data));return data;
}
const state=async()=>(await fetch(config.url+'/state',{headers:{Authorization:'Bearer '+config.token}})).json();
const lines=file=>{try{return fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(l=>JSON.parse(l));}catch{return [];}};
async function main(){
  try{
    hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
    hub.stderr.on('data',c=>errors+=c);
    config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json');
    db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
    const before=new Set((await state()).rooms.map(r=>r.id));
    await control({action:'create',name:'compact-test'});
    const room=(await state()).rooms.find(r=>!before.has(r.id)).id;
    const add=(name,provider,thread)=>{
      const id=randomUUID();
      db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,?,'approved')").run(id,room,name);
      db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,?,?,?,'dev')").run(id,root,provider,provider==='claude'?'sonnet':'gpt',thread);
      return id;
    };
    const claude=add('클로드','claude','thread-claude'),codex=add('코덱스','codex','thread-codex');
    const messages=()=>db.prepare("SELECT body FROM messages WHERE room=? AND author=? ORDER BY seq").all(room,'system:compact:'+room).map(r=>r.body);

    // 1) Claude: 두 번 불러도(예약 중복) 턴이 끝난 뒤 한 번만, 턴 중에는 실행하지 않는다
    await control({action:'user_message',room,to:claude,text:'COMPACT-GO '+claude});
    await until(()=>lines(compactLog).length>=1,'compaction ran after the turn');
    await sleep(800);
    const turn=lines(turnLog).find(t=>t.member===claude);
    assert.equal(turn.first.ok,true);assert.equal(turn.second.alreadyQueued,true,'두 번째 호출은 이미 예약됨');
    assert.equal(turn.ranDuringTurn,false,'턴이 도는 동안에는 압축하지 않는다');
    assert.equal(lines(compactLog).length,1,'한 번만 실행');
    const run=lines(compactLog)[0];
    assert.deepEqual(run.args,['--resume','thread-claude','/compact'],'현재 세션 ID로 --resume <id> /compact');
    assert(run.at>=turn.end-50,'턴이 끝난 뒤에 실행');
    await until(()=>messages().some(m=>/맥락 압축 끝/.test(m)),'success record');
    assert(messages().some(m=>/9,000 → 1,200 토큰/.test(m)),'전후 토큰이 기록된다: '+messages());
    assert.equal(db.prepare('SELECT thread FROM cli_sessions WHERE member=?').get(claude).thread,'thread-claude');

    // 2) Claude가 아니면 거절(rotate_session 안내), 실행 없음
    await control({action:'user_message',room,to:codex,text:'COMPACT-GO '+codex});
    const t2=await until(()=>lines(turnLog).find(t=>t.member===codex),'codex turn');
    assert.equal(t2.first.ok,false);assert.match(t2.first.error,/Claude 에이전트만 지원해요.*rotate_session/);
    await sleep(600);assert.equal(lines(compactLog).length,1,'Claude가 아니면 실행하지 않는다');

    // 3) 실패해도 세션은 그대로, 방에 실패 기록
    fs.writeFileSync(path.join(root,'compact-fail'),'1');
    await control({action:'user_message',room,to:claude,text:'COMPACT-GO '+claude+' 다시 한 번 압축해 줘'});
    await until(()=>lines(compactLog).length>=2,'second compaction attempt '+JSON.stringify(lines(turnLog).map(t=>[t.member===claude?'claude':'codex',t.first,t.second]))+' '+JSON.stringify(messages())+' DEL '+JSON.stringify(db.prepare("SELECT d.seq,d.state,d.priority,m.body FROM deliveries d JOIN messages m ON m.seq=d.seq WHERE m.room=? ORDER BY d.seq DESC LIMIT 4").all(room).map(r=>[r.seq,r.state,r.priority,r.body.slice(0,30)])));
    await until(()=>messages().some(m=>/맥락 압축 실패 — 세션은 그대로예요/.test(m)),'failure record');
    assert.equal(db.prepare('SELECT thread FROM cli_sessions WHERE member=?').get(claude).thread,'thread-claude','실패해도 세션 ID는 그대로');
    // 압축이 끝나면 에이전트가 다시 일할 수 있다(바쁨 표시가 풀림)
    await control({action:'user_message',room,to:claude,text:'그냥 질문이에요'});
    await until(()=>db.prepare("SELECT COUNT(*) n FROM messages WHERE room=? AND author=? AND body LIKE '네 %'").get(room,claude).n>=3,'agent works again after compaction');

    console.log('Passed: compact_session (runs once after the turn, not during it, Claude only, duplicate-safe, failure keeps the session).');
  }finally{
    try{db?.close();}catch{}
    if(hub&&hub.exitCode===null){const closed=once(hub,'exit');hub.kill();await closed;}
    await sleep(400);
    try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

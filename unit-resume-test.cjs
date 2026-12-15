'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 작업 이어가기 (#7877): 열린 항목이 남은 작업 단위가 실행 중인 턴·대기 없이 멈추면 허브가 감독에게 보호 턴을 넣는다.
// 재현: #7839(부모)의 하위 작업 검증 답이 검증 요청(#7874)에 매달려 부모로 돌아가지 않아 2·3차가 멈췄다.
// 확인: 멈춘 단위는 감독에게 이어가기 턴(relay_root=부모)이 가고, 최대 2번, 같은 때 중복 없음.
// 같은 방에 더 새로운 열린 단위가 있으면 새 것만, 질문 카드가 열려 있으면 건드리지 않는다. 오래 쓴 방의 묵은 전달 기록(accepted·queued)은
// 막지 않고, 담당자가 보고만 하고 완료 처리 안 한 하위 작업은 이어가기 턴에 검증하라고 적는다(#7920).
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-resume-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home'])fs.mkdirSync(path.join(root,dir),{recursive:true});
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath}));
fs.writeFileSync(path.join(root,'local/settings.json'),JSON.stringify({agentHosts:false}));
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
const fs=require('node:fs'),path=require('node:path');
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});exports.discoverModels=async()=>[];exports.cliCommand=()=>null;
exports.runCodex=async(project,prompt,session,provider,model,effort,options={})=>{
  const p=String(prompt),cur=p.slice(p.lastIndexOf('Current request (seq'));
  fs.appendFileSync(path.join(${JSON.stringify(root)},'turns.jsonl'),JSON.stringify({cur:cur.slice(0,120)})+'\\n');
  await new Promise(r=>setTimeout(r,300));
  return {id:session||'t',reply:'이어서 살펴봤어요.'};
};`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const STALL=2500;
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home'),
  AGENT_ROOM_UNIT_STALL_MS:String(STALL),AGENT_ROOM_UNIT_STALL_CHECK_MS:'300'};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,errors='';
async function until(check,label,ms=40000){const end=Date.now()+ms;while(Date.now()<end){const v=await check();if(v)return v;await sleep(200);}throw Error('Timed out: '+label+'\n'+errors.slice(-1500));}
async function control(body){
  const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
  const r=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});
  const data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data;
}
const state=async()=>(await fetch(config.url+'/state?limit=5&logs=0',{headers:{Authorization:'Bearer '+config.token}})).json();
async function main(){
  const killer=setTimeout(()=>{console.error('Timed out (whole test)\n'+errors.slice(-1500));try{hub?.kill();}catch{}process.exit(1);},120000);
  hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
  hub.stderr.on('data',p=>errors+=p);
  config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json');
  const db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
  try{
    const old=new Date(Date.now()-10*60000).toISOString();
    const seed=async(name)=>{
      const before=new Set((await state()).rooms.map(r=>r.id));
      await control({action:'create',name});
      const room=(await state()).rooms.find(r=>!before.has(r.id)).id;
      const sup=randomUUID();
      db.exec('BEGIN');
      try{
      db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'감독','approved')").run(sup,room);
      db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'claude','opus',?,'dev')").run(sup,root,'t-'+sup);
      const msg=(author,body,relay)=>Number(db.prepare('INSERT INTO messages(room,author,request,body,created,relay_root) VALUES(?,?,?,?,?,?)').run(room,author,randomUUID(),body,old,relay??null).lastInsertRowid);
      const parent=msg('human:'+room,'PARENT 전체적으로 진행해');
      db.prepare("INSERT INTO work_units(seq,room,kind,checklist,created) VALUES(?,?,'task',?,?)").run(parent,room,JSON.stringify([{text:'1차',state:'done'},{text:'2차 통계',state:'open'},{text:'3차 원격',state:'open'}]),old);
      const worker=randomUUID();
      db.prepare("INSERT INTO members(id,room,name,state,parent) VALUES(?,?,'일꾼','approved',?)").run(worker,room,sup);
      db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'claude','haiku',?,'dev')").run(worker,root,'t-'+worker);
      db.prepare("INSERT INTO handoff_tasks(room,title,summary,next,owner,status,revision,updated,verifier,job_seq) VALUES(?,?,?,?,?,'done',2,?,?,?)").run(room,'하위 작업','','검증',sup,old,sup,parent);
      const openTask=Number(db.prepare("INSERT INTO handoff_tasks(room,title,summary,next,owner,status,revision,updated,verifier,job_seq) VALUES(?,?,?,?,?,'open',1,?,?,?)").run(room,'장애 복구 검증','','검증',worker,old,sup,parent).lastInsertRowid);
      msg(sup,'하위 작업 맡김',parent);
      const verify=msg('system:'+room,'작업 #1 위임 요청: [검증 요청] 하위 작업');
      msg(sup,'[[HANDOFF_COMPLETE:1]] 검증 끝',verify); // reply hangs off the verification request, not the parent
      msg(worker,'장애 복구 검증 끝났어요 (완료 처리는 안 함)',parent);
      // Stale rows a long-used room keeps forever: an old accepted and an old queued delivery for the supervisor.
      const ancient=Number(db.prepare('INSERT INTO messages(room,author,request,body,created) VALUES(?,?,?,?,?)').run(room,'human:'+room,randomUUID(),'아주 옛날',new Date(Date.now()-30*86400000).toISOString()).lastInsertRowid);
      db.prepare("INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,'accepted',1)").run(ancient,sup);
      db.exec('COMMIT');
      return {room,sup,parent,msg,openTask,worker};
      }catch(e){db.exec('ROLLBACK');throw e;}
    };
    const A=await seed('resume-a');
    const B=await seed('resume-b');
    const newer=B.msg('human:'+B.room,'다른 걸 하자');                 // a newer request with its own open unit
    db.prepare("INSERT INTO work_units(seq,room,kind,checklist,created) VALUES(?,?,'task',?,?)").run(newer,B.room,JSON.stringify([{text:'새 일',state:'open'}]),old);
    B.msg(B.sup,'새 일 시작',newer);
    const D=await seed('resume-d'); D.msg('human:'+D.room,'잘 돌아갔어?');      // a newer question without open work does not block
    const C=await seed('resume-c');
    db.prepare("INSERT INTO agent_questions(id,room,member,question,created) VALUES(?,?,?,?,?)").run(randomUUID(),C.room,C.sup,'어떻게 할까요?',old); // waiting for the user

    const resumes=room=>db.prepare("SELECT m.seq,m.request,m.relay_root,m.recipient FROM messages m WHERE m.room=? AND m.request LIKE 'unit-resume:%' ORDER BY m.seq").all(room);
    const first=await until(()=>resumes(A.room)[0],'first resume turn');
    assert.equal(first.request,'unit-resume:'+A.parent+':1');
    assert.equal(first.relay_root,A.parent,'the resume turn hangs off the parent request');
    assert.equal(first.recipient,A.sup,'sent to the supervisor (verifier of the sub-task)');
    const body=db.prepare('SELECT body FROM messages WHERE seq=?').get(first.seq).body;
    assert.match(body,/2\. 2차 통계/);assert.match(body,new RegExp('하위 작업 #'+A.openTask+'.*보고함.*HANDOFF_COMPLETE:'+A.openTask));assert.doesNotMatch(body,/하위 작업 #\d+ "하위 작업"/,'done sub-tasks are not listed');assert.match(body,/3\. 3차 원격/);assert.doesNotMatch(body,/1\. 1차/);
    await until(()=>fs.existsSync(path.join(root,'turns.jsonl'))&&/이어가기/.test(fs.readFileSync(path.join(root,'turns.jsonl'),'utf8')),'supervisor ran the resume turn');
    await until(()=>db.prepare("SELECT state FROM deliveries WHERE seq=?").get(first.seq)?.state==='answered','resume turn answered');
    assert.equal(resumes(A.room).length,1,'no duplicate while the room is busy or recently active');
    const second=await until(()=>resumes(A.room)[1],'second resume after another quiet period',30000);
    assert.equal(second.request,'unit-resume:'+A.parent+':2');
    await until(()=>db.prepare("SELECT state FROM deliveries WHERE seq=?").get(second.seq)?.state==='answered','second resume answered');
    await sleep(STALL*2+1500);
    assert.equal(resumes(A.room).length,2,'at most two resumes per unit');
    const bRes=resumes(B.room);assert.ok(bRes.length>=1&&bRes.every(r=>r.relay_root===newer),'only the newest open unit is resumed: '+JSON.stringify(bRes));
    assert.ok(resumes(D.room).length>=1,'a newer answered question does not block the older unit');
    assert.equal(resumes(C.room).length,0,'an open question card means the room waits for the user');
    console.log('Passed: a stalled work unit (open items, nothing running or queued) gets a protected resume turn for its supervisor, at most twice, only the newest unit with open work, not while a question waits, not blocked by stale deliveries, and it names sub-tasks reported but never completed.');
  }finally{
    clearTimeout(killer);
    db.close();hub.kill();await sleep(400);removeTempRoot(root);
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 백그라운드 작업 대기 (#145, 사용자 요청 #8268): [[WAIT:JOB 설명 / pid 또는 로그]]로 배포·긴 시험을 기다리는 중이면
// 멈춤이 아니라 "진행 중 · 설명 (마지막 활동 n분 전)"으로 보이고, 작업 이어가기 감시가 건드리지 않는다.
// 끝나면(pid 사라짐·로그 JOB_DONE) 그 에이전트를 한 번 깨우고, 죽으면(로그가 오래 그대로) 멈춤 알림으로 한 번 깨운다.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-bgjob-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home'])fs.mkdirSync(path.join(root,dir),{recursive:true});
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath}));
fs.writeFileSync(path.join(root,'local/settings.json'),JSON.stringify({agentHosts:false}));
const turnLog=path.join(root,'turns.jsonl'),parseLog=path.join(root,'parse-job.log');
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
const fs=require('node:fs');
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});exports.discoverModels=async()=>[];exports.cliCommand=()=>null;
exports.runCodex=async(project,prompt,session)=>{
  const p=String(prompt),cur=p.slice(p.lastIndexOf('Current request (seq'));
  fs.appendFileSync(${JSON.stringify(turnLog)},JSON.stringify({cur:cur.slice(0,160)})+'\\n');
  if(cur.includes('JOBWAIT'))return {id:session||'t',reply:'[[WAIT: JOB v9.9.9 배포 / '+${JSON.stringify(parseLog)}+']]\\n배포를 돌려 두고 기다려요.'};
  if(cur.includes('PLAINWAIT'))return {id:session||'t',reply:'[[WAIT: 사용자 답변 필요]]\\n물어봤어요.'};
  return {id:session||'t',reply:'네.'};
};`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const STALL=1500;
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home'),
  AGENT_ROOM_UNIT_STALL_MS:String(STALL),AGENT_ROOM_UNIT_STALL_CHECK_MS:'300',AGENT_ROOM_JOB_FRESH_MS:'60000'};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,errors='';const children=[];
async function until(check,label,ms=30000){const end=Date.now()+ms;while(Date.now()<end){const v=await check();if(v)return v;await sleep(200);}throw Error('Timed out: '+label+'\n'+errors.slice(-1500));}
async function control(body){
  const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
  const r=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});
  const data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data;
}
const state=async()=>(await fetch(config.url+'/state?limit=5&logs=0',{headers:{Authorization:'Bearer '+config.token}})).json();
async function main(){
  const killer=setTimeout(()=>{console.error('Timed out (whole test)\n'+errors.slice(-1500));try{hub?.kill();}catch{}process.exit(1);},150000);
  hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
  hub.stderr.on('data',p=>errors+=p);
  config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json');
  const db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
  try{
    const old=new Date(Date.now()-10*60000).toISOString();
    const seed=async(name,{unit=true}={})=>{
      const before=new Set((await state()).rooms.map(r=>r.id));
      await control({action:'create',name});
      const room=(await state()).rooms.find(r=>!before.has(r.id)).id;
      const sup=randomUUID();
      db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'감독','approved')").run(sup,room);
      db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'claude','opus',?,'dev')").run(sup,root,'t-'+sup);
      let seq=null;
      if(unit){
        seq=Number(db.prepare('INSERT INTO messages(room,author,request,body,created) VALUES(?,?,?,?,?)').run(room,'human:'+room,randomUUID(),'배포까지 해 줘',old).lastInsertRowid);
        db.prepare("INSERT INTO work_units(seq,room,kind,checklist,created) VALUES(?,?,'task',?,?)").run(seq,room,JSON.stringify([{text:'배포',state:'open'}]),old);
      }
      return {room,sup,seq};
    };
    const wait=(s,kind,target,label)=>db.prepare('INSERT INTO agent_waits(member,room,kind,target,label,baseline,root,since_seq) VALUES(?,?,?,?,?,?,?,0)').run(s.sup,s.room,kind,target,label,Date.now()-5*60000,s.seq);
    const resumes=room=>db.prepare("SELECT seq FROM messages WHERE room=? AND request LIKE 'unit-resume:%'").all(room);
    const wakes=room=>db.prepare("SELECT body FROM messages WHERE room=? AND request LIKE 'wait-wake:%'").all(room);
    const member=async(room,id)=>(await state()).members.find(m=>m.id===id);

    // 0) 대조군: 대기 없이 멈춘 작업은 이어가기 턴을 받는다(감시가 살아 있다는 증거).
    const C=await seed('bg-control');
    await until(()=>resumes(C.room).length>0,'control unit is resumed');

    // 1) 살아 있는 pid를 기다리는 작업은 멈춤이 아니다: 이어가기도 없고 화면은 진행 중
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});children.push(child);
    const A=await seed('bg-pid');wait(A,'job',String(child.pid),'v1.0.149 배포');
    await sleep(STALL*3+1200);
    assert.equal(resumes(A.room).length,0,'a unit waiting on a live background job must not be resumed as stalled');
    const m=await member(A.room,A.sup);
    assert.equal(m.waitJob?.alive,true);assert.equal(m.waitJob.label,'v1.0.149 배포');assert.equal(m.waitLabel,null,'not shown as plain 대기');
    const board=(await control({action:'status_board',room:A.room})).rows.find(r=>r.seq===A.seq);
    assert.equal(board.statusLabel,'진행 중');assert.equal(board.background.label,'v1.0.149 배포');
    assert.equal(wakes(A.room).length,0,'no wake while the job is alive');
    // 화면 문구: PC와 휴대폰이 같은 형식 "진행 중 · 설명 (마지막 활동 n분 전)"
    for(const file of ['index.html','remote-site/page.html']){
      const src=fs.readFileSync(path.join(root,file),'utf8');
      assert(src.includes("'진행 중 · '+job.label+' (마지막 활동 '"),file+' shows the background job text');
      assert(/waitJob/.test(src),file+' reads waitJob');
    }

    // 2) 끝나면(pid가 사라짐) 한 번만 깨운다
    child.kill();
    await until(()=>wakes(A.room).length===1,'woken once when the job ends');
    assert.match(wakes(A.room)[0].body,/백그라운드 작업이 끝났어요: v1\.0\.149 배포/);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM agent_waits WHERE member=?').get(A.sup).n,0,'the wait is cleared after the wake');
    await sleep(1500);assert.equal(wakes(A.room).length,1,'woken only once');

    // 3) 로그에 종료 표시(JOB_DONE)가 나오면 끝난 것
    const doneLog=path.join(root,'done.log');fs.writeFileSync(doneLog,'step 1\nJOB_DONE\n');
    const B=await seed('bg-log-done');wait(B,'job',doneLog,'긴 시험');
    await until(()=>wakes(B.room).length===1,'log end mark wakes');
    assert.match(wakes(B.room)[0].body,/끝났어요: 긴 시험/);

    // 4) 죽으면(로그가 오래 그대로) 멈춤으로 보고 한 번 깨운다
    const deadLog=path.join(root,'dead.log');fs.writeFileSync(deadLog,'starting...\n');
    const past=new Date(Date.now()-30*60000);fs.utimesSync(deadLog,past,past);
    const D=await seed('bg-dead');wait(D,'job',deadLog,'멈춘 배포');
    await until(()=>wakes(D.room).length===1,'dead job wakes once');
    assert.match(wakes(D.room)[0].body,/멈춘 것으로 보여요: 멈춘 배포/);
    await until(()=>resumes(D.room).length>0,'after the job died the unit is treated as stalled again');

    // 5) 로그가 최근에 바뀌고 있으면 살아 있다(pid 없이)
    const liveLog=path.join(root,'live.log');fs.writeFileSync(liveLog,'working...\n');
    const E=await seed('bg-log-live');wait(E,'job',liveLog,'로그만 있는 배포');
    await sleep(STALL*2+800);
    assert.equal(resumes(E.room).length,0);assert.equal(wakes(E.room).length,0);
    assert.equal((await member(E.room,E.sup)).waitJob.alive,true);

    // 5b) 에이전트 대기: 기다리던 상대의 답이 이미 턴으로 전달됐으면 대기 알림으로 또 깨우지 않는다(P0-2 중복 턴).
    const AW=await seed('bg-agent-dup');const peer=randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state,paused) VALUES(?,?,'동료','approved',1)").run(peer,AW.room);
    const peerReply=Number(db.prepare('INSERT INTO messages(room,author,request,body,created,relay_root) VALUES(?,?,?,?,?,?)').run(AW.room,peer,randomUUID(),'끝났어요',new Date().toISOString(),AW.seq).lastInsertRowid);
    db.prepare("INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,'answered',1)").run(peerReply,AW.sup);
    wait(AW,'agent',peer,'동료');
    await until(()=>db.prepare('SELECT COUNT(*) n FROM agent_waits WHERE member=?').get(AW.sup).n===0,'agent wait dropped after the reply was delivered');
    await sleep(1200);assert.equal(wakes(AW.room).length,0,'the awaited reply was already a turn: no extra wake');
    // 대조군: 상대 답이 전달되지 않았으면(오프라인) 한 번 깨운다
    const AO=await seed('bg-agent-offline');const peer2=randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state,paused) VALUES(?,?,'동료','approved',1)").run(peer2,AO.room);
    wait(AO,'agent',peer2,'동료');
    await until(()=>wakes(AO.room).length===1,'offline peer wait wakes once');

    // 6) 실제 답에서 [[WAIT:JOB ...]]이 등록된다. 일반 [[WAIT: 이유]]는 "대기: 이유"로만 보이고 깨우지 않는다
    fs.writeFileSync(parseLog,'deploy running\n');
    const F=await seed('bg-parse',{unit:false});
    await control({action:'user_message',room:F.room,text:'JOBWAIT 배포 돌려 두고 기다려'});
    const row=await until(()=>db.prepare("SELECT kind,target,label FROM agent_waits WHERE member=?").get(F.sup),'WAIT:JOB registered');
    assert.deepEqual({kind:row.kind,target:row.target,label:row.label},{kind:'job',target:parseLog,label:'v9.9.9 배포'});
    const reply=await until(()=>db.prepare("SELECT body FROM messages WHERE room=? AND author=? AND body LIKE '%배포를 돌려%'").get(F.room,F.sup),'reply posted');
    assert(/\(진행 중 · v9\.9\.9 배포\)/.test(reply.body)&&!reply.body.includes(parseLog),'the reply shows 진행 중 without the log path: '+reply.body);
    const G=await seed('bg-plain',{unit:false});
    await control({action:'user_message',room:G.room,text:'PLAINWAIT 물어보고 기다려'});
    const gm=await until(async()=>{const x=await member(G.room,G.sup);return x?.waitNote&&x;},'plain wait note');
    assert.equal(gm.waitNote,'사용자 답변 필요');assert.equal(gm.waitJob,null);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM agent_waits WHERE member=?').get(G.sup).n,0,'a plain wait is display-only');

    // 7) 실제 release.ps1 성공 로그 형식(GitHub 릴리스 URL + ZIP + SHA256SUMS.txt)은 종료 5초/11분 뒤에도 'ended'로 판정되고 1회만 깨운다
    const realReleaseLog=path.join(root,'release-real.log');
    fs.writeFileSync(realReleaseLog,[
      'Package: C:\\Temp\\Agent-Room-v1.0.149-Windows.zip (963ce13)',
      'https://github.com/lemoncube7/agent-room-local/releases/tag/v1.0.149',
      'v1.0.149',
      'Agent-Room-v1.0.149-Windows.zip',
      'SHA256SUMS.txt'
    ].join('\n')+'\n');
    const past11m=new Date(Date.now()-11*60000);fs.utimesSync(realReleaseLog,past11m,past11m);
    const H=await seed('bg-real-release');wait(H,'job',realReleaseLog,'실제 배포 로그');
    await until(()=>wakes(H.room).length===1,'real release log end wakes once');
    assert.match(wakes(H.room)[0].body,/끝났어요: 실제 배포 로그/);
    await sleep(1200);
    assert.equal(wakes(H.room).length,1,'real release log wakes only once even when 11m old');

    console.log('Passed: background job wait (alive pid/log is 진행 중 and not resumed, end wakes once, dead job is stalled and wakes once, WAIT:JOB parsed, plain WAIT shows 대기: reason, real release log format, PC·phone text).');
  }finally{
    clearTimeout(killer);
    for(const c of children)try{c.kill();}catch{}
    try{db.close();}catch{}
    if(hub&&hub.exitCode===null){hub.kill();await sleep(500);}
    try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

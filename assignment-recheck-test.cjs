'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 자동 배정 결과 확인 시험 (#8048 6단계): 배정받은 에이전트가 모두 no_reply로 끝나 아무도 답하지 않은 사람 메시지를
// 한 번만 실행 감독에게 다시 맡기고, 노리플라이·철회·이미 시도한 경우·맡길 사람이 없는 경우를 가린다.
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
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});
exports.discoverModels=async()=>[];
exports.cliCommand=()=>null;
exports.runCodex=async()=>({id:'t',reply:'재배정 확인했습니다',usage:{turns:1,inputTokens:1,outputTokens:1,costUsd:0}});
`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,AGENT_ROOM_RECHECK_AFTER_MS:'400',AGENT_ROOM_RECHECK_CHECK_MS:'300',ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home')};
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
    const worker1=add('일꾼1','claude','sonnet'),worker2=add('일꾼2','claude','haiku'),sup=add('감독','claude','opus');
    db.prepare("UPDATE room_ranking SET exec_supervisor=? WHERE room=?").run(sup,room);
    if(!db.prepare('SELECT 1 FROM room_ranking WHERE room=?').get(room))throw Error('room_ranking row missing');
    db.prepare("INSERT OR IGNORE INTO members(id,room,name,state) VALUES('human:t',?,'나','human')").run(room);
    let nextSeq=0;
    const human=(body,{retracted=0,states=[['일꾼1','no_reply'],['일꾼2','failed']]}={})=>{
      db.exec('BEGIN');
      try{
        const seq=Number(db.prepare("INSERT INTO messages(room,author,request,body,created,retracted) VALUES(?,'human:t',?,?,?,?)").run(room,'req-'+(++nextSeq)+'-'+randomUUID(),body,new Date().toISOString(),retracted).lastInsertRowid);
        for(const [name,state] of states)db.prepare("INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,?,1)").run(seq,{일꾼1:worker1,일꾼2:worker2,감독:sup}[name],state);
        db.exec('COMMIT');
        return seq;
      }catch(e){db.exec('ROLLBACK');throw e;}
    };
    const recheckMsg=seq=>db.prepare("SELECT seq,recipient,body FROM messages WHERE request=?").get('assign-recheck:'+seq);
    const warnMsg=seq=>db.prepare("SELECT body FROM messages WHERE room=? AND author LIKE 'system:recheck:%' AND body LIKE ?").get(room,'%seq '+seq+':%');

    // 제외 대상: 노리플라이·철회·일부 답함·진행 중
    const noReply=human('참고만 해 주세요 답장 안 해도 돼요');
    const retracted=human('이건 철회됨',{retracted:1});
    const answered=human('한 명은 답했어요',{states:[['일꾼1','answered'],['일꾼2','no_reply']]});
    const running=human('아직 일하는 중',{states:[['일꾼1','working'],['일꾼2','no_reply']]});
    // 1) 모두 no_reply/failed → 감독에게 1회 다시 배정
    const lost=human('이 질문에 아무도 답하지 않았어요');
    const firstRe=await until(()=>recheckMsg(lost),'recheck message');
    assert.equal(firstRe.recipient,sup,'re-assigned to the exec supervisor');
    assert(firstRe.body.includes('처음 배정된 에이전트가 답하지 않아 다시 배정됨'),firstRe.body);
    assert(firstRe.body.includes('이 질문에 아무도 답하지 않았어요'));
    await sleep(1800);
    for(const [label,seq] of [['no-reply request',noReply],['retracted',retracted],['partly answered',answered],['still running',running]])assert.equal(recheckMsg(seq),undefined,label+' must not be re-assigned');
    // 2) 2회째는 다시 배정하지 않음: 감독도 no_reply로 끝나게 해도 같은 메시지는 더 보내지 않는다
    db.prepare("UPDATE deliveries SET state='no_reply' WHERE seq=? AND member=?").run(lost,sup);
    await sleep(1800);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM messages WHERE request=?").get('assign-recheck:'+lost).n,1,'only one re-assignment per message');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM assignment_rechecks WHERE seq=?').get(lost).n,1);
    // 3) 감독이 이미 시도한 메시지(감독 포함 모두 끝남): 아직 시도 안 한 에이전트에게 간다
    const supTried=human('감독이 이미 시도함',{states:[['일꾼1','no_reply'],['감독','no_reply']]});
    const fallback=await until(()=>recheckMsg(supTried),'fallback recheck');
    assert.equal(fallback.recipient,worker2,'falls back to an agent that has not tried yet');
    // 4) 다시 맡길 사람이 없으면 안내 한 줄
    const nobody=human('모두 시도함',{states:[['일꾼1','no_reply'],['일꾼2','failed'],['감독','no_reply']]});
    const warn=await until(()=>warnMsg(nobody),'warning line');
    assert(warn.body.startsWith('⚠ seq '+nobody),warn.body);
    assert.equal(recheckMsg(nobody),undefined,'nobody to re-assign to');

    console.log('Passed: assignment recheck (supervisor re-assigned once, no repeat, exclusions, fallback, warning when nobody is left).');
  }finally{
    try{db?.close();}catch{}
    if(hub&&hub.exitCode===null){const closed=once(hub,'exit');hub.kill();await closed;}
    await sleep(400);
    try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

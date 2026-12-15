'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 회의 참가자 범위 시험 (사용자 #7839): "클로드계와 반중력계가 회의해"처럼 계열을 지정하면
// 판정 AI가 2명만 골라도 해당 계열 전원이 참여하고, 시작 줄에 대상 인원이, 의견이 끝나면 응답 인원이 보여야 한다.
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
const fs=require('node:fs'),path=require('node:path');
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});
exports.discoverModels=async()=>[];
exports.cliCommand=()=>null;
exports.runCodex=async(project,prompt,session,provider,model,effort,options={})=>{
  if(options.rank){ // 판정 AI는 일부(오퍼스·수소)만 고른다 — 허브 보정이 없으면 2명만 참여한다
    return {id:'judge',reply:JSON.stringify({ranks:[{name:'오퍼스',rank:1,instruction:''},{name:'수소',rank:1,instruction:''},{name:'소네트',rank:0,instruction:''},{name:'하이쿠',rank:0,instruction:''},{name:'네온',rank:0,instruction:''},{name:'솔',rank:0,instruction:''}],coordinate:true,coordinateMode:'discuss',opinionsFirst:true,direct:[],wrapUp:true,workItems:[]}),usage:{turns:1,inputTokens:10,outputTokens:10,costUsd:0}};
  }
  return {id:session||'t',reply:'의견: 동의합니다. [AGREED]',usage:{turns:1,inputTokens:10,outputTokens:10,costUsd:0}};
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
    const ids={};
    for(const [name,provider,model] of [['오퍼스','claude','opus'],['소네트','claude','sonnet'],['하이쿠','claude','haiku'],['수소','agy','gemini-4-hydrogen-high'],['네온','agy','gemini-4-neon-high'],['솔','codex','gpt-6.2-sol']])ids[name]=add(name,provider,model);

    await control({action:'user_message',room,text:'클로드계와 반중력계가 회의해: 배포 순서 정하자'});
    const seq=db.prepare("SELECT seq FROM messages WHERE room=? AND body LIKE '클로드계와 반중력계가 회의해%'").get(room).seq;
    const start=await until(()=>db.prepare("SELECT body FROM messages WHERE room=? AND relay_root=? AND body LIKE '%회의 참여 대상%'").get(room,seq),'meeting start line');
    assert(start.body.includes('5명'),'start line must show 5 targets: '+start.body);
    for(const name of ['오퍼스','소네트','하이쿠','수소','네온'])assert(start.body.includes(name),name+' missing in start line');
    assert(!start.body.includes('솔'),'codex must not be in a claude+agy meeting');
    const plan=db.prepare('SELECT coordinate_mode FROM reply_plans WHERE seq=?').get(seq);
    assert(plan.coordinate_mode==='discuss','plan must be a meeting: '+JSON.stringify(plan));
    const joined=db.prepare('SELECT member FROM deliveries WHERE seq=? AND priority>0').all(seq).map(r=>r.member);
    for(const name of ['오퍼스','소네트','하이쿠','수소','네온'])assert(joined.includes(ids[name]),name+' not queued as participant');
    assert(!joined.includes(ids['솔']),'솔 must stay out');
    const answered=await until(()=>db.prepare("SELECT body FROM messages WHERE room=? AND relay_root=? AND body LIKE '%의견 응답%'").get(room,seq),'response count line',40000);
    assert(/응답 5명 \/ 참여 대상 5명/.test(answered.body),'response line: '+answered.body);

    console.log('Passed: meeting participants (family-scoped meeting joins all 5 despite a 2-person judge, start/response counts shown).');
  }finally{
    try{db?.close();}catch{}
    if(hub&&hub.exitCode===null){const closed=once(hub,'exit');hub.kill();await closed;}
    await sleep(400);
    try{removeTempRoot(root);}catch{}
  }
}
// 순수 함수 시험: 계열어 해석
const {resolveMeetingScope:scope}=require('./meeting-scope.cjs');
{
  const M=[['오퍼스','claude'],['소네트','claude'],['하이쿠','claude'],['수소','agy'],['네온','agy'],['솔','codex']].map(([n,p])=>({id:n,name:n,provider:p,available:true}));
  assert.deepEqual(scope('클로드계와 반중력계가 회의해',M).target,['오퍼스','소네트','하이쿠','수소','네온']);
  assert.deepEqual(scope('반중력계끼리 검토해',M).target,['수소','네온']);
  assert.deepEqual(scope('코덱스 빼고 다 회의해',M).target,['오퍼스','소네트','하이쿠','수소','네온']);
  assert.deepEqual(scope('계열별 대표 한 명씩 회의해',M).target,['오퍼스','수소','솔']);
  assert.equal(scope('오늘 회의 결과 알려줘',M),null,'no family word → untouched');
  assert.equal(scope('코덱스 빼고 배포해',M),null,'exclusion without "everyone" → untouched');
  // A mention or a refusal of a meeting must not start one (#7874 review).
  assert.equal(scope('회의 말고 클로드계가 바로 고쳐',M).wantsMeeting,false);
  assert.equal(scope('어제 회의에서 클로드계가 말한 거 정리해줘',M).wantsMeeting,false);
  assert.equal(scope('클로드계는 회의 하지 마',M).wantsMeeting,false);
  assert.equal(scope('클로드계와 반중력계가 어떻게 하면 좋을지 회의해볼래?',M).wantsMeeting,true);
  assert.equal(scope('반중력계끼리 의견 모아 봐',M).wantsMeeting,true);
  const paused=M.map(m=>m.id==='네온'?{...m,available:false,reason:'일시정지'}:m);
  const r=scope('반중력계 회의해',paused);assert.deepEqual(r.present,['수소']);assert.equal(r.missing[0].name,'네온');
}
main().catch(e=>{console.error(e);process.exitCode=1;});

// #8048 6단계: 독립 의견 단계는 담당·분담 발언 금지, 이후 라운드는 이견·근거 중심.
{
  const src=require('node:fs').readFileSync(require('node:path').join(__dirname,'hub.cjs'),'utf8');
  require('node:assert').match(src,/\[Independent opinion phase\][^']*Do not assign owners, split work/,'opinion phase forbids owner/split proposals');
  require('node:assert').match(src,/\(round>1\|\|opinions\.length\)\?'brief Korean reply focused on remaining disagreements/,'later rounds focus on disagreements with evidence');
  console.log('Passed: meeting opinion phase excludes work division; later rounds focus on disagreements.');
}

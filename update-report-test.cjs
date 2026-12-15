'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 업데이트 직후 자동 점검 시험 (#7839 3차): 지난번 실행 버전과 달라진 채 허브가 켜지면 스스로 점검해
// 한 줄 결과를 방 시스템 메시지와 state.updateReport로 남긴다. 가짜 업데이트: local/last-run-version.json을 옛 버전으로 둔다.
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
exports.runCodex=async()=>({id:'t',reply:'ok',usage:{turns:1,inputTokens:1,outputTokens:1,costUsd:0}});
`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,AGENT_ROOM_POST_CHECK_DELAY_MS:'300',AGENT_ROOM_POST_CHECK_WAIT_MS:'2500',ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home')};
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
    const appVersion=fs.readFileSync(path.join(root,'VERSION'),'utf8').trim();
    const siteExpected=JSON.parse(fs.readFileSync(path.join(root,'remote-site/release.json'),'utf8')).siteVersion;
    add('점검용','claude','sonnet');
    await control({action:'user_message',room,text:'업데이트 점검 시험용 메시지'});
    assert(!fs.existsSync(path.join(root,'local/update-report.json')),'first start without a previous version must not report');
    const restart=async()=>{
      db.close();const closed=once(hub,'exit');hub.kill();await closed;
      fs.rmSync(path.join(root,'local/hub.json'),{force:true});
      hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
      hub.stderr.on('data',c=>errors+=c);
      config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json after restart');
      db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
    };
    const lastMsg=()=>db.prepare("SELECT body FROM messages WHERE room=? AND author LIKE 'system:update:%' ORDER BY seq DESC LIMIT 1").get(room)?.body;

    // 1) 원격 사이트 없음: 점검 정상 한 줄
    db.close();const c1=once(hub,'exit');hub.kill();await c1;
    fs.writeFileSync(path.join(root,'local/last-run-version.json'),JSON.stringify({version:'0.0.1'}));
    fs.rmSync(path.join(root,'local/hub.json'),{force:true});
    hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});hub.stderr.on('data',c=>errors+=c);
    config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json 2');
    db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
    const m1=await until(lastMsg,'report message 1');
    assert(m1.includes('0.0.1 → '+appVersion+' 완료 · 점검 정상'),m1);
    assert(m1.includes('원격 사이트 없음')&&/에이전트 \d+명/.test(m1),m1);
    const st1=await state();assert.equal(st1.updateReport?.to,appVersion);assert.equal(st1.updateReport?.ok,true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root,'local/last-run-version.json'),'utf8')).version,appVersion,'current version recorded');

    // 2) 같은 버전으로 다시 켜면 새 점검을 하지 않는다 (중복 방지)
    const reportsBefore=db.prepare("SELECT COUNT(*) n FROM messages WHERE author LIKE 'system:update:%'").get().n;
    await restart();await sleep(1500);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM messages WHERE author LIKE 'system:update:%'").get().n,reportsBefore,'no new report when version unchanged');

    // 3) 사이트가 뒤처짐: 한 줄로 알리고 자동 사이트 업데이트는 하지 않는다(autoSiteUpdate 꺼짐)
    db.close();const c3=once(hub,'exit');hub.kill();await c3;
    fs.writeFileSync(path.join(root,'local/last-run-version.json'),JSON.stringify({version:'0.0.2'}));
    fs.writeFileSync(path.join(root,'local/remote-config.json'),JSON.stringify({site:'https://update-report-test.example.workers.dev',enabled:false,remoteMode:'off',deviceKey:'',siteAccess:'',directKey:''}));
    fs.writeFileSync(path.join(root,'local/remote-alive.json'),JSON.stringify({site:'https://update-report-test.example.workers.dev',at:Date.now(),siteVersion:'0.0.1',pid:999999}));
    fs.rmSync(path.join(root,'local/hub.json'),{force:true});
    hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});hub.stderr.on('data',c=>errors+=c);
    config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json 3');
    db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
    const m3=await until(()=>{const b=lastMsg();return b&&b.includes('0.0.2 →')?b:null;},'report message 3');
    assert(m3.includes('사이트는 0.0.1 그대로')&&m3.includes('사이트 업데이트 필요'),m3);
    assert(m3.startsWith('⚠️'),m3);
    assert(siteExpected&&siteExpected!=='0.0.1','test needs a newer siteVersion than 0.0.1');

    console.log('Passed: post-update check (normal one-liner, no repeat on same version, stale site reported).');
  }finally{
    try{db?.close();}catch{}
    if(hub&&hub.exitCode===null){const closed=once(hub,'exit');hub.kill();await closed;}
    await sleep(400);
    try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 연결된 기기 시험 (#7839 3차, 작업 #137): 직접 연결 기기마다 따로 토큰을 받아 목록에 보이고, 끊으면 바로 401이 된다.
// 목록·끊기는 이 PC 화면(로컬 쿠키)에서만, 기기 쪽에서는 403. 목록에 키·토큰·해시가 나가지 않는다. 승인 기록에 승인한 곳이 남는다.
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
    const DIRECT_KEY='k'.repeat(48);
    const cfgFile=path.join(root,'local/remote-config.json');
    fs.writeFileSync(cfgFile,JSON.stringify({site:'',deviceKey:'',siteAccess:'',enabled:false,remoteMode:'direct',directKey:DIRECT_KEY}));
    const localCookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
    const ctl=async(cookie,body)=>{const r=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});return {status:r.status,data:await r.json().catch(()=>({}))};};
    const login=async ua=>{const r=await fetch(config.url+'/?key='+DIRECT_KEY,{redirect:'manual',headers:{'User-Agent':ua}});assert.equal(r.status,302);const m=/agent_room_direct=([^;]+)/.exec(r.headers.get('set-cookie')||'');assert(m,'device cookie issued');return m[1];};
    const stateWith=async token=>(await fetch(config.url+'/',{headers:{Cookie:'agent_room_direct='+token}})).status;

    // 1) 직접 연결 로그인 → 기기별 토큰(직결 키가 아님), 목록에 보임
    const phone=await login('Mozilla/5.0 (Linux; Android 14; Pixel) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36');
    const laptop=await login('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 Edg/120.0');
    assert.notEqual(phone,DIRECT_KEY,'cookie must not be the shared direct key');assert.notEqual(phone,laptop);
    assert.equal(await stateWith(phone),200);assert.equal(await stateWith(laptop),200);
    const listed=await ctl(localCookie,{action:'list_remote_devices'});
    assert.equal(listed.status,200,JSON.stringify(listed.data));
    const names=listed.data.remoteDevices.map(d=>d.name);
    assert(names.includes('Chrome · Android')&&names.includes('Edge · Windows'),'names: '+names);
    const raw=JSON.stringify(listed.data);
    for(const secret of [DIRECT_KEY,phone,laptop,fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim()])assert(!raw.includes(secret),'list must not expose secrets');
    assert(!/token|hash/i.test(raw),'list must not expose token fields');

    // 2) 기기 쪽(원격)에서는 목록·끊기 403
    for(const body of [{action:'list_remote_devices'},{action:'revoke_remote_device',id:'x'}]){
      const r=await ctl('agent_room_direct='+phone,body);assert.equal(r.status,403,body.action+' from a device must be 403');
    }

    // 3) 이 PC에서 끊으면 그 기기만 바로 401
    const phoneId=listed.data.remoteDevices.find(d=>d.name==='Chrome · Android').id;
    const revoked=await ctl(localCookie,{action:'revoke_remote_device',id:phoneId});
    assert.equal(revoked.status,200);assert(!revoked.data.remoteDevices.some(d=>d.id===phoneId));
    assert.equal(await stateWith(phone),401,'revoked device is locked out');
    assert.equal(await stateWith(laptop),200,'other device keeps working');
    assert.equal((await ctl(localCookie,{action:'revoke_remote_device',id:'nope'})).status,400,'unknown id is an error');

    // 4) 승인 기록에 승인한 곳이 남고 /approval-logs로 나온다
    db.prepare("INSERT INTO approval_logs(id,room,member,name,tool,input,decision,created,decided,by_source,by_device) VALUES('a1',?,'m','에이전트','Bash','ls','allowed',?,?,'direct','Edge · Windows')").run(room,new Date().toISOString(),new Date().toISOString());
    const logs=await (await fetch(config.url+'/approval-logs',{headers:{Cookie:localCookie}})).json();
    assert.equal(logs.approvalLogs.find(l=>l.id==='a1').by_source,'direct');
    const hubSrc=fs.readFileSync(path.join(root,'hub.cjs'),'utf8'),ui=fs.readFileSync(path.join(root,'index.html'),'utf8');
    assert(/logApproval\(item,always\?'allowed_always':item\.state,\{source:remoteSource==='direct'\?'direct':'site'\}\)/.test(hubSrc),'remote approvals record the source');
    assert(/isLocalSession\?\{source:'pc'\}/.test(hubSrc),'PC approvals record the source');
    assert(ui.includes('승인한 곳'),'approval log window shows the source');

    // 5) 직접 연결 주소를 새로 만들면 기기 목록도 모두 지워진다
    await ctl(localCookie,{action:'rotate_direct_key',room});
    assert.equal(await stateWith(laptop),401,'rotating the direct key cuts every device');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM remote_devices').get().n,0);

    console.log('Passed: remote devices (per-device token, list without secrets, 403 from devices, revoke → 401, approval source, rotate clears).');
  }finally{
    try{db?.close();}catch{}
    if(hub&&hub.exitCode===null){const closed=once(hub,'exit');hub.kill();await closed;}
    await sleep(400);
    try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

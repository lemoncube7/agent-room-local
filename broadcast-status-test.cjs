'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Broadcast room status test (user seq 7502, room "블루 스카이 모드"): in a "모두 답변" room deliveries are unranked
// (priority NULL). The prompt's room status must call every agent an active responder, not "context only"; before
// the fix all agents were told they were only informed and most answered [[AGENT_ROOM_NO_REPLY]].
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-broadcast-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home','docs/architecture'])fs.mkdirSync(path.join(root,dir),{recursive:true});
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath}));
fs.writeFileSync(path.join(root,'local/settings.json'),JSON.stringify({agentHosts:false}));
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
const fs=require('node:fs'),path=require('node:path');
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});
exports.discoverModels=async()=>[];
exports.cliCommand=()=>null;
exports.runCodex=async(project,prompt,session,provider)=>{
  const p=String(prompt), i=p.indexOf('Room status (priority');
  fs.appendFileSync(path.join(${JSON.stringify(root)},'prompts.jsonl'),JSON.stringify({provider,status:p.slice(i,p.indexOf('\\n\\n',i)>0?p.indexOf('\\n\\n',i):i+600),cur:p.slice(p.lastIndexOf('Current request (seq'),p.lastIndexOf('Current request (seq')+120)})+'\\n');
  return {id:session||'t',reply:provider+' 답'};
};
`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home')};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,errors='';
async function until(check,label,ms=40000){const end=Date.now()+ms;while(Date.now()<end){const v=await check();if(v)return v;await sleep(250);}throw Error('Timed out: '+label+'\n'+errors.slice(-2000));}
async function control(body){
  const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
  const r=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});
  const data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data;
}
const state=async()=>(await fetch(config.url+'/state',{headers:{Authorization:'Bearer '+config.token}})).json();
const prompts=()=>fs.existsSync(path.join(root,'prompts.jsonl'))?fs.readFileSync(path.join(root,'prompts.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(l=>JSON.parse(l)):[];
async function main(){
  hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
  hub.stderr.on('data',p=>errors+=p);
  config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json');
  const db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
  try{
    const before=new Set((await state()).rooms.map(r=>r.id));
    await control({action:'create',name:'broadcast-test'});
    const room=(await state()).rooms.find(r=>!before.has(r.id)).id;
    await control({action:'room_ranking',room,mode:'broadcast'});
    const a=randomUUID(), b=randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드','approved')").run(a,room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'claude','opus',?,'dev')").run(a,root,'t-'+a);
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'코덱스','approved')").run(b,room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'codex','gpt-6.2-sol',?,'dev')").run(b,root,'t-'+b);
    await control({action:'user_message',room,text:'BROADCAST 블루 모드 만들어 줘'});
    const got=await until(()=>{const p=prompts().filter(x=>/BROADCAST/.test(x.cur));return p.length>=2?p:null;},'both agents ran');
    for(const p of got){
      const me=p.status.split('\n').find(l=>l.includes('(you)'));
      assert.ok(me&&/priority 1/.test(me)&&!/context only/.test(me),p.provider+' must be an active responder: '+p.status);
      assert.ok(!p.status.split('\n').some(l=>l.startsWith('- ')&&/context only/.test(l)),'no agent is "context only" in a broadcast room: '+p.status);
    }
    const seq=db.prepare("SELECT seq FROM messages WHERE body LIKE 'BROADCAST%'").get().seq;
    assert.deepEqual(db.prepare('SELECT DISTINCT priority FROM deliveries WHERE seq=?').all(seq).map(r=>r.priority),[null],'broadcast deliveries stay unranked');
    console.log('Passed: broadcast room — unranked deliveries are shown to every agent as active responders (priority 1), not context only.');
  }finally{
    try{db.close();}catch{}
    if(hub.exitCode===null){const c=once(hub,'exit');hub.kill();await c;}
    await sleep(500);try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

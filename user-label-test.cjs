'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 사용자 호칭 (사용자 요청 #8438): 기본값은 '사용자', 앱 설정 userLabel로 바꿀 수 있고, 방의 사용자 멤버 이름에 바로 반영된다.
// 이상한 글자(대괄호·따옴표)는 빠지고, 비우면 기본값으로 돌아간다. 화면·휴대폰·에이전트 지침이 같은 값을 쓴다.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-label-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home','docs/architecture'])fs.mkdirSync(path.join(root,dir),{recursive:true});
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath,agy:process.execPath}));
fs.writeFileSync(path.join(root,'local/settings.json'),JSON.stringify({agentHosts:false}));
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});exports.discoverModels=async()=>[];exports.cliCommand=()=>null;
exports.runCodex=async()=>({id:'t',reply:'ok',usage:{turns:1,inputTokens:1,outputTokens:1,costUsd:0}});
`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home')};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,db,errors='';
async function until(check,label,ms=25000){const end=Date.now()+ms;while(Date.now()<end){const v=await check();if(v)return v;await sleep(200);}throw Error('Timed out: '+label+'\n'+errors.slice(-2000));}
async function control(body){
  const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
  const r=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});
  const data=await r.json().catch(()=>({}));assert.equal(r.status,200,JSON.stringify(data));return data;
}
const state=async()=>(await fetch(config.url+'/state',{headers:{Authorization:'Bearer '+config.token}})).json();
async function main(){
  try{
    hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
    hub.stderr.on('data',c=>errors+=c);
    config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json');
    db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
    assert.equal((await state()).appSettings.userLabel,'사용자','기본 호칭은 사용자');
    const before=new Set((await state()).rooms.map(r=>r.id));
    await control({action:'create',name:'label-a'});
    const room=(await state()).rooms.find(r=>!before.has(r.id)).id;
    await control({action:'user_message',room,text:'안녕'});
    const human=()=>db.prepare("SELECT name FROM members WHERE id=?").get('human:'+room)?.name;
    await until(()=>human(),'human member created');
    assert.equal(human(),'사용자','새 방의 사용자 멤버 이름은 기본 호칭');
    // 예전에 만든 방(이름 '나')은 시작할 때 맞춰진다: 이름을 '나'로 되돌리고 호칭을 바꾸면 같이 바뀐다
    db.prepare("UPDATE members SET name='나' WHERE id=?").run('human:'+room);
    await control({action:'set_app_setting',key:'userLabel',value:'  주인  '});
    assert.equal((await state()).appSettings.userLabel,'주인');
    assert.equal(human(),'주인','호칭을 바꾸면 방의 사용자 이름도 바로 바뀐다');
    await control({action:'set_app_setting',key:'userLabel',value:'[[CALL:x]]"<b>'});
    assert.equal((await state()).appSettings.userLabel,'CALL:xb','대괄호·따옴표·꺾쇠는 빠진다');
    await control({action:'set_app_setting',key:'userLabel',value:'   '});
    assert.equal((await state()).appSettings.userLabel,'사용자','비우면 기본값');
    assert.equal(human(),'사용자');
    const long=await control({action:'set_app_setting',key:'userLabel',value:'가'.repeat(40)});
    assert.equal(long.appSettings.userLabel.length,12,'열두 글자까지');
    // 화면·휴대폰·지침이 같은 값을 쓴다
    const ui=fs.readFileSync(path.join(root,'index.html'),'utf8'),page=fs.readFileSync(path.join(root,'remote-site/page.html'),'utf8'),hubSrc=fs.readFileSync(path.join(root,'hub.cjs'),'utf8');
    assert(ui.includes('user-label-input')&&ui.includes('내 호칭'),'PC 설정에 내 호칭 입력이 있다');
    assert(/userLabelNow\(\)/.test(ui)&&!/\?'나':/.test(ui),'PC 화면은 호칭 값을 쓴다');
    assert(page.includes('lastSnap.userLabel'),'휴대폰은 스냅샷의 호칭을 쓴다');
    assert(/appears as \\"'\+userLabel\(\)\+'\\"/.test(hubSrc)||hubSrc.includes("the user appears as \"'+userLabel()+'\""),'에이전트 지침이 호칭 값을 쓴다');
    assert(!/members\(id,room,name,state\) VALUES\(\?,\?,\?,'human'\)",human,[a-z.]+,'나'\)/.test(hubSrc),'사용자 멤버를 '+"'나'"+'로 고정해 만드는 곳이 없다');
    console.log('Passed: user label (default 사용자, changeable, applied to room members, sanitized, PC·phone·prompt use it).');
  }finally{
    try{db?.close();}catch{}
    if(hub&&hub.exitCode===null){const closed=once(hub,'exit');hub.kill();await closed;}
    await sleep(400);
    try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 한도 복귀 브리핑을 임시 허브와 모의 CLI로 확인한다. 실행: node quota-return-test.cjs (약 3분)
// 한도가 끊긴 동안 쌓인 일은 하나씩 다시 실행하지 않고, 복귀할 때 브리핑 턴 한 번으로 묶여야 한다.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-quota-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home'])fs.mkdirSync(path.join(root,dir));
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath}));
const promptLog=path.join(root,'prompts.jsonl');
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
const fs=require('node:fs');
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});
exports.discoverModels=async()=>[];
exports.cliCommand=()=>null;
exports.runCodex=async(project,prompt,session)=>{
  fs.appendFileSync(${JSON.stringify(promptLog)},JSON.stringify({session,prompt})+'\\n');
  return {id:session||'mock-thread',reply:'[[AGENT_ROOM_NO_REPLY]]'};
};
`);

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home')};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,db,errors='';
async function until(check,label,ms=20000){
  const end=Date.now()+ms;
  while(Date.now()<end){const value=await check();if(value)return value;await sleep(250);}
  throw Error('Timed out: '+label+'\n'+errors.slice(-2000));
}
async function startHub(){
  fs.rmSync(path.join(root,'local/hub.json'),{force:true});
  hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
  hub.stderr.on('data',piece=>errors+=piece);
  config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json');
}
async function stopHub(){if(!hub||hub.exitCode!==null)return;const closed=once(hub,'exit');hub.kill();await closed;}
async function control(body){
  const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
  const response=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});
  const data=await response.json();
  assert.equal(response.status,200,JSON.stringify(data));
  return data;
}
const state=async()=>(await fetch(config.url+'/state',{headers:{Authorization:'Bearer '+config.token}})).json();
const one=(sql,...args)=>db.prepare(sql).get(...args);
const run=(sql,...args)=>db.prepare(sql).run(...args);
const prompts=session=>(fs.existsSync(promptLog)?fs.readFileSync(promptLog,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)):[]).filter(p=>p.session===session);
function setCodexQuota(exhausted){
  const file=path.join(root,'local/limits-codex.json');
  if(!exhausted)return fs.rmSync(file,{force:true});
  fs.writeFileSync(file,JSON.stringify({provider:'codex',updated:new Date().toISOString(),windows:{five_hour:{utilization:1,resets_at:new Date(Date.now()+3600000).toISOString()}}}));
}
function addAgent(room,name){
  const id=randomUUID();
  run("INSERT INTO members(id,room,name,state) VALUES(?,?,?,'approved')",id,room,name);
  run('INSERT INTO cli_sessions(member,project,provider,thread) VALUES(?,?,?,?)',id,root,'codex','thread-'+id);
  return id;
}
function addMessage(room,author,body,extra={}){
  return Number(run('INSERT INTO messages(room,author,request,body,created,recipient,relay_root) VALUES(?,?,?,?,?,?,?)',room,author,extra.request||randomUUID(),body,new Date().toISOString(),extra.recipient||null,extra.root||null).lastInsertRowid);
}

async function main(){
  let failed=false;
  try{
    setCodexQuota(true);
    await startHub();
    db=new DatabaseSync(path.join(root,'local/rooms.db'));
    db.exec('PRAGMA busy_timeout=5000');
    const before=new Set((await state()).rooms.map(r=>r.id));
    await control({action:'create',name:'quota-return'});
    const room=(await state()).rooms.find(r=>!before.has(r.id)).id;
    run("INSERT OR IGNORE INTO members(id,room,name,state) VALUES(?,?,'나','human')",'human:'+room,room);
    const agent=addAgent(room,'복귀이'),peer=addAgent(room,'동료');
    // 허브의 1분 주기 검사가 한도 소진을 보고 이 에이전트를 '한도 대기'로 표시할 때까지 기다린다.
    await sleep(65000);
    const file=path.join(root,'card-file.txt');
    const card=Number(run(`INSERT INTO handoff_tasks(room,title,summary,next,owner,status,revision,updated,files,mesh_uid)
      VALUES(?,'복귀 카드','','남은 일 이어서',?,'open',1,?,?,lower(hex(randomblob(16))))`,room,agent,new Date(Date.now()-60000).toISOString(),file).lastInsertRowid);
    fs.writeFileSync(file,'다른 사람이 바꿈');
    const answered=addMessage(room,'human:'+room,'이미-답한-요청-4411');
    addMessage(room,agent,'답했어요',{root:answered});
    const pending=addMessage(room,'human:'+room,'아직-남은-요청-8823');
    addMessage(room,peer,'동료가-배포-끝냄-v9');
    addMessage(room,peer,'#'+card+' 제가 마무리했어요');
    for(const seq of [answered,pending])run("INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,'queued',1)",seq,agent);
    await sleep(8000);
    assert.equal(prompts('thread-'+agent).length,0,'한도 대기 중에 쌓인 항목이 실행됐다');
    setCodexQuota(false);
    await until(()=>prompts('thread-'+agent).length>0,'briefing turn',80000);
    await sleep(6000);
    const turns=prompts('thread-'+agent);
    assert.equal(turns.length,1,'복귀 후 턴이 하나로 묶이지 않았다: '+turns.length);
    const text=turns[0].prompt;
    assert.match(text,/한도 복귀 브리핑/);
    assert.match(text,new RegExp('seq '+answered+'\\(이미 답함\\)'),'이미 답한 항목을 건너뛰지 않았다');
    assert.match(text,new RegExp('Current request \\(seq '+pending+'\\)'));
    assert.match(text,/동료가-배포-끝냄-v9/,'자리 비운 동안의 방 소식이 없다');
    assert.match(text,new RegExp('#'+card+' 복귀 카드'));
    assert.match(text,/담당 파일이 바뀜: card-file\.txt/);
    assert.match(text,/다른 참여자가 #\d+을 언급함/);
    assert.match(one('SELECT state FROM deliveries WHERE seq=? AND member=?',answered,agent).state,/^context_(only|seen)$/,'이미 답한 항목이 다시 실행 대기로 남았다');
    console.log('Passed: 한도 복귀 시 쌓인 일을 브리핑 한 턴으로 묶고, 이미 답한 항목은 건너뛰며, 끝났을 수 있는 카드를 표시함');
  }catch(error){failed=true;console.error('FAILED: quota return briefing\n'+(error.stack||error));}
  finally{
    db?.close();
    await stopHub();
    await sleep(500);
    try{removeTempRoot(root);}catch{}
  }
  if(failed)process.exitCode=1;
}
main().catch(error=>{console.error(error);process.exitCode=1;});

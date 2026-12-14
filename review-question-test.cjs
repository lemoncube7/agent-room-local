'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// After a second cross-review rejection the hub used to close the unit with "사용자 확인 필요" in the report only, so
// nobody was woken and the user never heard (네온, seq 7635). Now a question card in the author's name asks the user,
// and the answer goes back to the author.
const assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-reviewq-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home','docs/architecture','proj'])fs.mkdirSync(path.join(root,dir),{recursive:true});
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath}));
fs.writeFileSync(path.join(root,'local/settings.json'),JSON.stringify({agentHosts:false}));
fs.writeFileSync(path.join(root,'local/app-settings.json'),JSON.stringify({crossReview:true,quotaCascade:false}));
const proj=path.join(root,'proj');
const git=(...args)=>execFileSync('git',args,{cwd:proj,windowsHide:true,stdio:'pipe',env:{...process.env,GIT_COMMITTER_DATE:'2000-01-01T00:00:00',GIT_AUTHOR_DATE:'2000-01-01T00:00:00'}});
git('init','-q');git('config','user.email','t@example.com');git('config','user.name','t');git('config','core.autocrlf','false');
fs.writeFileSync(path.join(proj,'a.txt'),'x\n');git('add','.');git('commit','-qm','base');
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
const {spawn}=require('node:child_process');const fs=require('node:fs'),path=require('node:path');
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});exports.discoverModels=async()=>[];exports.cliCommand=()=>null;
function mcp(options,calls){return new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[options.roomBridge,'room'],{env:{...process.env,AGENT_ROOM_TURN:options.roomToolToken},stdio:['pipe','pipe','inherit'],windowsHide:true});
  let buf='',id=0;const waiting=new Map(),out=[];
  child.stdout.on('data',c=>{buf+=c;for(let i=buf.indexOf('\\n');i>=0;i=buf.indexOf('\\n')){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;const m=JSON.parse(line);waiting.get(m.id)?.(m);}});
  const rpc=(method,params)=>new Promise(r=>{const n=++id;waiting.set(n,r);child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:n,method,params})+'\\n');});
  (async()=>{await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'m',version:'1'}});
    for(const [name,args] of calls){const r=await rpc('tools/call',{name,arguments:args});out.push(name+':'+r.result.content[0].text.slice(0,200));}
    child.stdin.end();resolve(out);})().catch(reject);});}
exports.runCodex=async(project,prompt,session,provider,model,effort,options={})=>{
  const p=String(prompt),cur=p.slice(p.lastIndexOf('Current request (seq'));let calls=[];
  if(provider==='codex'&&/회차/.test(cur))calls=[['review_verdict',{pass:false,notes:'PRIVACY.md 문구 빠짐'}]];
  else if(provider==='claude'&&/교차 검토 반려/.test(cur))calls=[['close_work',{report:'고침'}]];
  else if(provider==='claude'&&/REVIEWQ/.test(cur)){
    fs.writeFileSync(path.join(${JSON.stringify(proj)},'a.txt'),Array.from({length:40},(_,i)=>'q'+i).join('\\n'));
    calls=[['checklist',{items:['코딩: 만들기']}],['check_item',{n:1,state:'done',evidence:'시험 통과'}],['close_work',{report:'완료'}]];
  }
  const out=calls.length?await mcp(options,calls):[];
  fs.appendFileSync(path.join(${JSON.stringify(root)},'turns.jsonl'),JSON.stringify({provider,cur:cur.slice(0,90),out})+'\\n');
  return {id:session||'t',reply:provider+' 끝'};
};`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home')};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,errors='';
async function until(check,label,ms=60000){const end=Date.now()+ms;while(Date.now()<end){const v=await check();if(v)return v;await sleep(250);}throw Error('Timed out: '+label+'\n'+errors.slice(-1500)+'\n'+(fs.existsSync(path.join(root,'turns.jsonl'))?fs.readFileSync(path.join(root,'turns.jsonl'),'utf8'):''));}
async function control(body){
  const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
  const r=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});
  const data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data;
}
const state=async()=>(await fetch(config.url+'/state?limit=50&logs=0',{headers:{Authorization:'Bearer '+config.token}})).json();
async function main(){
  hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
  hub.stderr.on('data',p=>errors+=p);
  config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json');
  const db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
  try{
    const before=new Set((await state()).rooms.map(r=>r.id));
    await control({action:'create',name:'reviewq'});
    const room=(await state()).rooms.find(r=>!before.has(r.id)).id;
    const author=randomUUID(), reviewer=randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드','approved')").run(author,room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'claude','opus',?,'dev')").run(author,proj,'t-'+author);
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'코덱스','approved')").run(reviewer,room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'codex','gpt-6.2-sol',?,'dev')").run(reviewer,root,'t-'+reviewer);
    await control({action:'user_message',room,text:'@클로드 REVIEWQ 기능 만들어 줘'});
    const unit=await until(()=>{const u=db.prepare("SELECT u.* FROM work_units u JOIN messages m ON m.seq=u.seq WHERE m.body LIKE '%REVIEWQ%'").get();return u?.closed_at?u:null;},'unit closed after two rejections');
    assert.equal(JSON.parse(unit.review).state,'rejected_final');
    const q=await until(()=>db.prepare('SELECT * FROM agent_questions WHERE room=? AND answered IS NULL').get(room),'question card');
    assert.equal(q.member,author,'the card is in the author\'s name so the answer reaches the author');
    assert.match(q.question,new RegExp('작업 #'+unit.seq+' .*2회 반려'));
    assert.match(q.details,/코덱스의 지적: PRIVACY\.md 문구 빠짐/);
    assert.deepEqual(JSON.parse(q.options),['작성자 클로드에게 지적대로 고치게 하기','지적은 넘기고 이대로 끝내기','다른 에이전트에게 고치게 맡기기']);
    const card=(await state()).questions.find(x=>x.id===q.id);
    assert.ok(card&&card.details,'the card and its details reach the screen');
    console.log('Passed: a twice-rejected cross review asks the user on a question card in the author\'s name, with the reviewer\'s notes.');
  }finally{
    try{db.close();}catch{}
    if(hub.exitCode===null){const c=once(hub,'exit');hub.kill();await c;}
    await sleep(300);try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

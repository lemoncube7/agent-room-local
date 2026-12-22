'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Room MCP tools test (seq 6474): a temporary hub + a mock CLI that starts the real "room" MCP server
// (bridge.cjs room) with the token the hub gives each turn, and calls the tools over stdio JSON-RPC.
// Checks: tools/list, checklist/check_item on the work card, record_decision into 08-decisions.md, ask_user +
// finish(wait) folded into the reply (question card, no raw tags), delegate errors, and that a forged token is refused.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-mcp-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home','docs/architecture'])fs.mkdirSync(path.join(root,dir),{recursive:true});
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath}));
fs.writeFileSync(path.join(root,'local/settings.json'),JSON.stringify({agentHosts:false}));
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
const {spawn}=require('node:child_process');
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});
exports.discoverModels=async()=>[];
exports.cliCommand=()=>null;
// A tiny MCP client: start the room server the way a CLI would and call tools in order.
function mcp(options,calls){
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[options.roomBridge,'room'],{env:{...process.env,AGENT_ROOM_TURN:options.roomToolToken},stdio:['pipe','pipe','inherit'],windowsHide:true});
    let buf='',id=0;const waiting=new Map(),out=[];
    child.stdout.on('data',c=>{buf+=c;for(let i=buf.indexOf('\\n');i>=0;i=buf.indexOf('\\n')){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;const m=JSON.parse(line);waiting.get(m.id)?.(m);}});
    const rpc=(method,params)=>new Promise(r=>{const n=++id;waiting.set(n,r);child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:n,method,params})+'\\n');});
    (async()=>{
      await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'mock',version:'1'}});
      const list=await rpc('tools/list',{});
      out.push(list.result.tools.map(t=>t.name).join(','));
      for(const [name,args] of calls){const r=await rpc('tools/call',{name,arguments:args});out.push(name+':'+(r.result.isError?'ERR ':'OK ')+r.result.content[0].text.slice(0,200));}
      child.stdin.end();resolve(out);
    })().catch(reject);
  });
}
exports.runCodex=async(project,prompt,session,provider,model,effort,options={})=>{
  const p=String(prompt);
  if(p.includes('MCP-STEP1')){
    const out=await mcp(options,[
      ['checklist',{items:['가 기능','나 기능']}],
      ['check_item',{n:1,state:'done'}],
      ['check_item',{n:1,state:'done',evidence:'room-mcp-test 통과'}],
      ['check_item',{n:2,state:'dropped'}],
      ['close_work',{report:'가 완료'}],
      ['checklist',{items:['다 추가 지시']}],
      ['check_item',{n:3,state:'done',evidence:'실제 화면은 확인 못 함'}],
      ['record_decision',{kind:'안함',title:'다 기능',reason:'범위 밖'}],
      ['record_decision',{kind:'예정',title:'라 기능',reason:'다음에 하기로 함',reopen:'통계를 볼 때'}],
      ['delegate',{name:'없는서브',task:'x'}],
      ['read_room',{limit:2}],
      ['ask_user',{question:'그래서 어떻게 할까요?'}],
      ['ask_user',{question:'배포 방식을 고를까요?',options:['1번','2번']}],
      ['ask_user',{question:'배포할까요?',details:'v1.0.140 변경분을 설치본에 반영합니다.',type:'ox'}],
      ['finish',{status:'wait',reason:'사용자 답 대기'}]
    ]);
    require('node:fs').writeFileSync(require('node:path').join(project,'mcp-log.json'),JSON.stringify(out));
    return {id:session||'t',reply:'MCP 답-1'};
  }
  return {id:session||'t',reply:'기타'};
};
`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home')};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,errors='';
async function until(check,label,ms=30000){const end=Date.now()+ms;while(Date.now()<end){const v=await check();if(v)return v;await sleep(250);}throw Error('Timed out: '+label+'\n'+errors.slice(-2000));}
async function control(body){
  const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
  const r=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});
  const data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data;
}
const state=async()=>(await fetch(config.url+'/state',{headers:{Authorization:'Bearer '+config.token}})).json();
async function main(){
  hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
  hub.stderr.on('data',p=>errors+=p);
  config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json');
  const db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
  try{
    const before=new Set((await state()).rooms.map(r=>r.id));
    await control({action:'create',name:'mcp-test'});
    const room=(await state()).rooms.find(r=>!before.has(r.id)).id;
    const agent=randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드','approved')").run(agent,room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'claude',?,'dev')").run(agent,root,'thread-'+agent);
    await control({action:'user_message',room,text:'MCP-STEP1 가와 나를 해 줘'});
    const reply=await until(()=>db.prepare("SELECT body FROM messages WHERE room=? AND author=? AND body LIKE '%MCP 답-1%'").get(room,agent),'reply');
    const log=JSON.parse(fs.readFileSync(path.join(root,'mcp-log.json'),'utf8'));
    assert.equal(log[0],'ask_user,call_agent,delegate,revise_task,attach_user,release_user,finish,checklist,check_item,close_work,review_verdict,record_architecture,record_decision,read_room,search_messages,room_status,set_effort,compact_session,rotate_session,important,check_git_scope,verification_cache,project_status,wake_agent');
    assert.match(log[1],/^checklist:OK /);
    assert.match(log[2],/^check_item:ERR .*evidence/,'done without evidence must be refused');
    assert.match(log[3],/^check_item:OK .*"done"/);
    assert.match(log[4],/^check_item:ERR .*reason/,'dropping without a reason must be refused');
    assert.match(log[5],/^close_work:ERR .*Items still open: 2\. 나 기능/,'closing with open items must be refused');
    assert.match(log[6],/^checklist:OK .*"items":1/,'checklist appends');
    assert.match(log[7],/^check_item:OK .*"unverified"/,'확인 못 함 is unverified');
    assert.match(log[8],/^record_decision:OK .*08-decisions\.md/);
    assert.match(log[9],/^record_decision:OK .*08-decisions\.md/);
    assert.match(log[10],/^delegate:ERR /);
    assert.match(log[11],/^read_room:OK .*MCP-STEP1/);
    assert.match(log[12],/^ask_user:ERR .*vague/);
    assert.match(log[13],/^ask_user:ERR .*bare labels/);
    assert.match(log[14],/^ask_user:OK /);
    assert.match(log[15],/^finish:OK /);
    assert.ok(!/\[\[/.test(reply.body),'raw tags in the posted reply: '+reply.body);
    const card=await until(async()=>(await state()).jobs.find(j=>j.room===room&&j.checklist?.length),'card');
    assert.deepEqual(card.checklist.map(i=>i.state),['done','open','unverified']);
    assert.equal(card.checklist[0].evidence,'room-mcp-test 통과');
    assert.ok(card.warnings.includes('미확인 1건'),JSON.stringify(card.warnings));
    assert.match(fs.readFileSync(path.join(root,'docs/architecture/08-decisions.md'),'utf8'),/## 하지 않기로 한 것\n\n- \*\*다 기능\*\* — 범위 밖/);
    assert.match(fs.readFileSync(path.join(root,'docs/architecture/08-decisions.md'),'utf8'),/## 예정\n\n- \*\*라 기능\*\* — 다음에 하기로 함/);
    const question=db.prepare('SELECT question,details FROM agent_questions WHERE room=? AND member=?').get(room,agent);
    assert.ok(question&&/배포할까요/.test(question.question)&&question.details.includes('v1.0.140'),'question card and details were not registered');
    // A forged token is refused.
    const forged=await fetch(config.url+'/tool',{method:'POST',headers:{Authorization:'Bearer '+config.token,'Content-Type':'application/json'},body:JSON.stringify({action:'room_tool',turn:agent+'.deadbeef',name:'read_room',args:{}})}).then(r=>r.json());
    assert.equal(forged.ok,false);
    console.log('Passed: room MCP tools (bound per turn) — list, checklist/items, decision record, delegate errors, room read, question card and wait folded into the reply, forged token refused.');
  }finally{
    try{db.close();}catch{}
    if(hub.exitCode===null){const c=once(hub,'exit');hub.kill();await c;}
    await sleep(500);try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

'use strict';
// 작업 단위 시험: 임시 허브 + 모의 CLI. 실행: node work-unit-test.cjs
// 확인: [[CHECKLIST]]·[[ITEM]]·[[CLOSE]]·[[ARCH]] 태그가 답에서 빠지고 허브에 기록되는지, 누락·축소 판정을 코드가 하는지,
// 아키텍처 기록이 docs/architecture 문서와 /state.jobs 카드 양쪽에 같은 내용으로 남는지, 원문 요청이 카드에 실리는지.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-unit-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home','docs/architecture'])fs.mkdirSync(path.join(root,dir),{recursive:true});
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'docs/architecture/06-ui-update.md'),'# UI\r\n\r\n본문\r\n');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath}));
fs.writeFileSync(path.join(root,'local/settings.json'),JSON.stringify({agentHosts:false}));
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});
exports.discoverModels=async()=>[];
exports.cliCommand=()=>null;
exports.runCodex=async(project,prompt,session)=>{
  const p=String(prompt);
  if(p.includes('UNIT-STEP1'))return {id:session||'t',reply:'[[CHECKLIST: 잘림 수정 ;; 카드 UI ;; 평가 세트]]\\n[[ITEM: 1 done]]\\n[[ITEM: 2 dropped]]\\n[[ARCH: 06 | 단위 카드 | 카드에 체크리스트 표시 | index.html | flowchart LR\\\\n  A[요청] --> B[카드]]]\\n1단계 답-UNIT'};
  if(p.includes('UNIT-STEP2'))return {id:session||'t',reply:'[[ITEM: 2 dropped: 시간 부족]]\\n[[CLOSE: 1 완료 / 3 못 함 / 2 축소]]\\n2단계 답-UNIT'+(p.includes('Original user request')?' PINNED':'')};
  if(p.includes('DECIDE-STEP1'))return {id:session||'t',reply:'[[DECISION: 안함 | 이름 호출 바로 전달 | 예외가 많다 | 판정이 느려지면]]\\n[[DECISION: 방향 | 사용자 수고 최소 | 빨리보다 덜 귀찮게]]\\n결정 답-1'};
  if(p.includes('DECIDE-STEP2'))return {id:session||'t',reply:'결정 답-2'+(p.includes('decided NOT to do: 이름 호출 바로 전달')?' SEEN':'')};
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
    await control({action:'create',name:'unit-test'});
    const room=(await state()).rooms.find(r=>!before.has(r.id)).id;
    const agent=randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드','approved')").run(agent,room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'claude',?,'dev')").run(agent,root,'thread-'+agent);
    const reply=marker=>db.prepare("SELECT body FROM messages WHERE room=? AND author=? AND body LIKE ?").get(room,agent,'%'+marker+'%');
    const request='UNIT-STEP1 잘림을 고치고, 카드를 예쁘게 하고, 평가 세트도 만들어';
    await control({action:'user_message',room,text:request});
    const first=await until(()=>reply('1단계 답-UNIT'),'first reply');
    assert.ok(!/\[\[(CHECKLIST|ITEM|ARCH)/.test(first.body),'태그가 답에 남았다: '+first.body);
    assert.match(first.body,/📐 아키텍처 기록: 단위 카드 → docs\/architecture\/06-ui-update\.md/);
    const doc=fs.readFileSync(path.join(root,'docs/architecture/06-ui-update.md'),'utf8');
    assert.match(doc,/## 변경 기록\r\n\r\n- \d{4}-\d\d-\d\d · \*\*단위 카드\*\* — 카드에 체크리스트 표시 \(파일: index\.html\) · 요청 #\d+\r\n```mermaid\r\nflowchart LR\r\n  A\[요청\] --> B\[카드\]\r\n```\r\n$/);
    let card=(await state()).jobs.find(j=>j.room===room);
    assert.ok(card,'카드가 없다');
    assert.equal(card.originalRequest,request);
    // 턴이 끝났고 남은 전달·작업이 없으므로 카드는 완료다. 그래서 끝까지 열린 3번도 '누락'이고, 종료 보고가 없다는 경고가 붙는다.
    assert.equal(card.status,'done');
    assert.deepEqual(card.checklist.map(i=>[i.state,i.missing]),[['done',false],['dropped',true],['open',true]]);
    assert.equal(card.architecture.length,1);
    assert.equal(card.architecture[0].diagram,'flowchart LR\n  A[요청] --> B[카드]');
    assert.deepEqual(card.warnings,['누락 2건','종료 보고 없음']);
    // 두 번째 턴: 같은 요청의 후속(에이전트 메시지에 relay_root가 걸린 경우)으로 이유를 달고 닫는다.
    const firstSeq=db.prepare('SELECT seq FROM messages WHERE room=? AND body=?').get(room,request).seq;
    await control({action:'user_message',room,text:'UNIT-STEP2 마무리'});
    // 새 사용자 메시지는 새 단위다. 같은 단위를 닫는 경우는 relay_root로 이어진 턴에서만 생긴다.
    await until(()=>reply('2단계 답-UNIT'),'second reply');
    const cards=(await state()).jobs.filter(j=>j.room===room);
    card=cards.find(j=>j.id===firstSeq);
    assert.deepEqual(card.checklist.map(i=>i.state),['done','dropped','open'],'다른 요청의 태그가 이전 단위를 바꿨다');
    const second=cards.find(j=>j.id!==firstSeq);
    assert.ok(second&&second.closingReport==='1 완료 / 3 못 함 / 2 축소','두 번째 요청이 자기 단위로 닫히지 않았다');
    // 질문 카드 답변(recipient가 있어도 answer-question:*) + 단일 위임(handoff_tasks 1건)도 공개 카드로 노출돼야 한다.
    const qSeq=Number(db.prepare("INSERT INTO messages(room,author,request,body,created,recipient) VALUES(?,?,'answer-question:q-test','[질문에 대한 답변]\\n질문: 배포할까요?\\n답변: O',?,?)").run(room,'human:'+room,new Date().toISOString(),agent).lastInsertRowid);
    db.prepare("INSERT INTO handoff_tasks(room,title,summary,next,status,owner,revision,job_seq,updated) VALUES(?,?,'요약','다음','open',?,1,?,?)").run(room,'단일 위임 테스트',agent,qSeq,new Date().toISOString());
    const qCard=await until(async()=>(await state()).jobs.find(j=>j.id===qSeq),'question-answer single-delegation card',8000);
    assert.ok(qCard&&qCard.tasks.some(t=>t.owner==='클로드'),'질문 답변 단일 위임 카드가 공개 노출되지 않았다');
    // 결정 기록: [[DECISION]] 태그가 08-decisions.md 해당 절에 붙고, 다음 턴 프롬프트에 "하지 않기로 한 것" 제목이 실린다.
    await control({action:'user_message',room,text:'DECIDE-STEP1 그건 안 하기로 해'});
    const d1=await until(()=>reply('결정 답-1'),'decision reply');
    assert.ok(!/\[\[DECISION/.test(d1.body),'결정 태그가 답에 남았다: '+d1.body);
    assert.match(d1.body,/🧭 결정 기록 \(안함\): 이름 호출 바로 전달 → docs\/architecture\/08-decisions\.md/);
    const decisions=fs.readFileSync(path.join(root,'docs/architecture/08-decisions.md'),'utf8');
    assert.match(decisions,/## 하지 않기로 한 것\n\n- \*\*이름 호출 바로 전달\*\* — 예외가 많다 · 다시 볼 조건: 판정이 느려지면 \(\d{4}-\d\d-\d\d · 요청 #\d+\)/);
    assert.match(decisions,/## 방향성\n\n- \*\*사용자 수고 최소\*\* — 빨리보다 덜 귀찮게/);
    await control({action:'user_message',room,text:'DECIDE-STEP2 다음 일'});
    await until(()=>reply('결정 답-2 SEEN'),'decisions block in the next prompt');
    console.log('Passed: work unit tags, hub-side missing/dropped judgement, architecture note (+Mermaid) to doc and card, question-answer & single-delegation visibility, decision records to 08-decisions.md and the prompt.');
  }finally{
    try{db.close();}catch{}
    if(hub.exitCode===null){const c=once(hub,'exit');hub.kill();await c;}
    await sleep(500);try{fs.rmSync(root,{recursive:true,force:true});}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

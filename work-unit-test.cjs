'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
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
  if(p.includes('Message to judge: MENTION-UNIT'))return {id:'judge',reply:JSON.stringify({ranks:[{name:'클로드',rank:1},{name:'검토자',rank:0}]})};
  if(p.includes('You are the response-priority judge')){
    const mtj=p.slice(p.lastIndexOf('Message to judge: '));
    if(mtj.includes('FOLLOWUP-UNIT'))return {id:'judge',reply:JSON.stringify({ranks:[{name:'클로드',rank:1},{name:'검토자',rank:0}]})};
    if(mtj.includes('FOLLOWUP-STEP1-NO-CALL')&&p.includes('even without @ or [[CALL]]'))return {id:'judge',reply:JSON.stringify({ranks:[{name:'클로드',rank:0},{name:'검토자',rank:1}]})};
    if(mtj.includes('FOLLOWUP-TAIL-MARKER')&&p.includes('even without @ or [[CALL]]'))return {id:'judge',reply:JSON.stringify({ranks:[{name:'클로드',rank:1}]})};
    if(mtj.includes('FOLLOWUP-ALL-DONE'))return {id:'judge',reply:JSON.stringify({ranks:[{name:'검토자',rank:0}]})};
  }
  if(!p.includes('You are the response-priority judge')){
    const idx=p.lastIndexOf('Current request (seq'), cur=idx>=0?p.slice(idx):p;
    if(cur.includes('FOLLOWUP-TAIL-MARKER'))return {id:session||'t',reply:'FOLLOWUP-ALL-DONE 모두 마쳤습니다.\\n[[DONE]]'};
    if(cur.includes('FOLLOWUP-STEP3-RECHECK'))return {id:session||'t',reply:'재검토 통과예요. '+'표 내용 '.repeat(900)+'\\n배포 전에 할 것 (클로드): FOLLOWUP-TAIL-MARKER 두 가지 반영\\n[[DONE]]'};
    if(cur.includes('FOLLOWUP-STEP2-FIX'))return {id:session||'t',reply:'[[CALL:검토자]]\\n보완 완료했습니다. FOLLOWUP-STEP3-RECHECK 부탁해요.\\n[[DONE]]'};
    if(cur.includes('FOLLOWUP-STEP1-NO-CALL'))return {id:session||'t',reply:'[[CALL:클로드]]\\n1차 지적 반영 부탁합니다. FOLLOWUP-STEP2-FIX\\n[[DONE]]'};
    if(cur.includes('FOLLOWUP-UNIT'))return {id:session||'t',reply:'초안 완료. 배포 전에 할 것 (검토자): FOLLOWUP-STEP1-NO-CALL 확인\\n[[DONE]]'};
  }
  if(p.includes('MENTION-UNIT')&&!p.includes('You are the response-priority judge')){
    const fixture=${JSON.stringify(path.join(root,'mention-fixture'))};
    if(require('node:fs').existsSync(fixture)){
      require('node:fs').unlinkSync(fixture);
      return {id:session||'t',reply:'수정했습니다. 이제 @검토자, MENTION-FOLLOW-UP 확인해 주세요.\\n[[DONE]]'};
    }
    if(p.includes('MENTION-FOLLOW-UP'))return {id:session||'t',reply:'MENTION-WOKE-REVIEWER\\n[[DONE]]'};
  }
  if(p.includes('DIRECT-UNIT')){
    if(p.includes('Message to judge: DIRECT-UNIT'))return {id:'judge',reply:JSON.stringify({ranks:[{name:'클로드',rank:1},{name:'검토자',rank:1},{name:'바로 실행',rank:1}],coordinate:true,coordinateMode:'work',direct:['바로 실행'],workItems:[{text:'세 작업 검증',owner:'클로드'}]})};
    if(p.includes('각 항목의 실제 결과와 확인 근거를 확인하고 check_item으로 기록하세요.'))return {id:session||'t',reply:'[[ITEM: 1 done: fixture execution evidence]]\\nreview recorded'};
    if(p.includes('Agent Room coordination turn:'))return {id:session||'t',reply:JSON.stringify({note:'[AGREED]',files:[],work:true})};
    if(session===require('node:fs').readFileSync(${JSON.stringify(path.join(root,'direct-session'))},'utf8')){
      const gate=${JSON.stringify(path.join(root,'allow-direct-finish'))};
      for(let n=0;n<150&&!require('node:fs').existsSync(gate);n++)await new Promise(r=>setTimeout(r,200));
    }
    return {id:session||'t',reply:'DIRECT-UNIT work done'};
  }
  if(p.includes('You are the response-priority judge')&&p.includes('AUTO-UNIT'))return {id:'judge',reply:JSON.stringify({ranks:[{name:'클로드',rank:1},{name:'검토자',rank:0}],workItems:[{text:'자동 요구 A',owner:'클로드'},{text:'자동 요구 B',owner:'검토자'}]})};
  if(p.includes('AUTO-UNIT')&&p.includes('Compare the proposed checklist')&&p.includes('담당 클로드'))return {id:session||'t',reply:'[[ITEM: 1 done]]\\nAUTO-CHECKLIST-SEEN'};
  if(p.includes('UNIT-STEP1'))return {id:session||'t',reply:'[[CHECKLIST: 잘림 수정 ;; 카드 UI ;; 평가 세트]]\\n[[ITEM: 1 done]]\\n[[ITEM: 2 dropped]]\\n[[ARCH: 06 | 단위 카드 | 카드에 체크리스트 표시 | index.html | flowchart LR\\\\n  A[요청] --> B[카드]]]\\n1단계 답-UNIT'};
  if(p.includes('UNIT-STEP2'))return {id:session||'t',reply:'[[ITEM: 2 dropped: 시간 부족]]\\n[[CLOSE: 1 완료 / 3 못 함 / 2 축소]]\\n2단계 답-UNIT'+(p.includes('Original user request')?' PINNED':'')};
  if(p.includes('DECIDE-STEP1'))return {id:session||'t',reply:'[[DECISION: 안함 | 이름 호출 바로 전달 | 예외가 많다 | 판정이 느려지면]]\\n[[DECISION: 방향 | 사용자 수고 최소 | 빨리보다 덜 귀찮게]]\\n결정 답-1'};
  if(p.includes('DECIDE-STEP2'))return {id:session||'t',reply:'결정 답-2'+(p.includes('decided NOT to do: 이름 호출 바로 전달')?' SEEN':'')};
  if(p.includes('DECIDE-STEP3'))return {id:session||'t',reply:'결정 답-3'+(!p.includes('Project decisions')&&!p.includes('When user input is needed to proceed')&&p.includes('Earlier room rules')&&!p.includes('Unit tools (room MCP):')?' COMPACT':'')};
  if(p.includes('PIPE-ITEM-CLOSE'))return {id:session||'t',reply:'[[CHECKLIST: 답변: 파이프 구분자 확인 ;; 제외 항목 확인]]\\n[[ITEM: 1 done | 파이프 구분자 근거]]\\n[[ITEM: 2 | dropped | 파이프 제외 사유]]\\n[[CLOSE: 파이프 근거로 정상 종료]]\\n파이프-답변'};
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
    assert.deepEqual(card.warnings,['누락 2건','완료 근거 없음 1건','종료 보고 없음']);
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
    await control({action:'user_message',room,text:'DECIDE-STEP3 같은 세션 이어서'});
    await until(()=>reply('결정 답-3 COMPACT'),'same-session compact prompt omits unchanged decisions & long policy');
    // [[ITEM: n done | 근거]] / [[ITEM: n | dropped | 사유]] 처럼 파이프 구분자를 써도 정상 파싱돼 종료 보류가 뜨지 않아야 한다(#8238).
    await control({action:'user_message',room,text:'PIPE-ITEM-CLOSE 파이프 구분자 확인'});
    const pipeReply=await until(()=>reply('파이프-답변'),'pipe-separated ITEM tag reply');
    assert.ok(!pipeReply.body.includes('종료 보류'),'파이프 구분자 ITEM 태그에서 종료 보류가 떴다: '+pipeReply.body);
    const pipeSeq=db.prepare("SELECT seq FROM messages WHERE room=? AND body LIKE 'PIPE-ITEM-CLOSE %'").get(room).seq;
    const pipeUnit=db.prepare('SELECT checklist,closed_at,closing FROM work_units WHERE seq=?').get(pipeSeq);
    assert.ok(pipeUnit&&pipeUnit.closed_at,'파이프 구분자 작업 단위가 닫히지 않았다');
    assert.equal(pipeUnit.closing,'파이프 근거로 정상 종료');
    assert.deepEqual(JSON.parse(pipeUnit.checklist).map(({state,evidence,reason})=>({state,evidence,reason})),[
      {state:'done',evidence:'파이프 구분자 근거',reason:null},
      {state:'dropped',evidence:null,reason:'파이프 제외 사유'},
    ]);
    const reviewer=randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'검토자','approved')").run(reviewer,room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'claude',?,'dev')").run(reviewer,root,'thread-'+reviewer);
    db.prepare("INSERT INTO room_ranking(room,enabled,mode) VALUES(?,1,'ranking') ON CONFLICT(room) DO UPDATE SET enabled=1,mode='ranking'").run(room);
    fs.writeFileSync(path.join(root,'mention-fixture'),'');
    await control({action:'user_message',room,text:'MENTION-UNIT 실행'});
    await until(()=>db.prepare("SELECT 1 FROM messages WHERE room=? AND author=? AND body='MENTION-WOKE-REVIEWER'").get(room,reviewer),'mention wakes the initially context-only reviewer');
    // 에이전트 답변 후속 판정 보강(seq 7818): 1차 직접 답변(member<>authorId) + 4번째 긴 후속 답변(replies>=4 해제 + 양끝 보존) 모두 [[CALL]] 없이 판정 모델이 동료를 깨운다.
    await control({action:'user_message',room,text:'FOLLOWUP-UNIT 4회차 후속 판정 확인'});
    await until(()=>reply('FOLLOWUP-ALL-DONE'),'judge-driven agent followup wakes peer on 1st and 4th(>3500 chars) replies without [[CALL]]');
    const followRoot=db.prepare("SELECT seq FROM messages WHERE room=? AND body LIKE 'FOLLOWUP-UNIT %'").get(room).seq;
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE relay_root=?').get(followRoot).n,5,'full 5-step followup chain completed without stall');
    assert.ok(db.prepare("SELECT COUNT(*) AS n FROM reply_plans p JOIN messages m ON m.seq=p.seq WHERE m.relay_root=? AND m.author NOT LIKE 'human:%'").get(followRoot).n>=2,'both 1st and 4th un-called agent replies were ranked');
    await control({action:'user_message',room,text:'AUTO-UNIT 두 항목 구현을 요청합니다.'});
    await until(()=>reply('AUTO-CHECKLIST-SEEN'),'judge checklist reaches the first turn');
    const auto=(await state()).jobs.find(j=>j.originalRequest.startsWith('AUTO-UNIT'));
    assert.deepEqual(auto.checklist.map(({text,owner,state})=>({text,owner,state})),[
      {text:'자동 요구 A',owner:'클로드',state:'unverified'},{text:'자동 요구 B',owner:null,state:'open'}]);
    const direct=randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'바로 실행','approved')").run(direct,room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'claude',?,'dev')").run(direct,root,'thread-'+direct);
    fs.writeFileSync(path.join(root,'direct-session'),'thread-'+direct);
    await control({action:'user_message',room,text:'DIRECT-UNIT 두 명은 조율하고 한 명은 바로 시작해 주세요.'});
    const directSeq=db.prepare("SELECT seq FROM messages WHERE room=? AND author=? AND body LIKE 'DIRECT-UNIT %'").get(room,'human:'+room).seq;
    const directJob=async()=>(await state()).jobs.find(j=>j.id===directSeq);
    const running=await until(async()=>{
      const job=await directJob();
      return job?.tasks.length===3&&job.tasks.filter(t=>t.owner!=='바로 실행').every(t=>t.status==='done')&&job;
    },'parallel direct job with finished coordination work');
    assert.equal(running.status,'running');
    assert.equal(running.summarySeq,null);
    fs.writeFileSync(path.join(root,'allow-direct-finish'),'');
    await until(async()=>{const job=await directJob();return job?.status==='done'&&job.summarySeq;},'direct task and checklist review joined completion');
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages WHERE request=?').get('job-review:'+directSeq).n,1);
    assert.equal((await directJob()).checklist[0].evidence,'fixture execution evidence');
    console.log('Passed: work unit tags, hub-side missing/dropped judgement, architecture note (+Mermaid) to doc and card, question-answer & single-delegation visibility, decision records to 08-decisions.md and the prompt.');
  }finally{
    try{db.close();}catch{}
    if(hub.exitCode===null){const c=once(hub,'exit');hub.kill();await c;}
    await sleep(500);try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

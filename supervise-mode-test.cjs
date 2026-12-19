'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// '관리자가 맡겨 관리함' 시험: 임시 허브 + 모의 CLI. 실행: node supervise-mode-test.cjs (약 1분)
// 확인: 관리자 자동 선정(Claude → Antigravity, Codex는 직접 고를 때만), 사용자 메시지는 관리자에게만, 아무 일꾼에게나 위임,
// 일꾼 질문은 관리자가 먼저(관리자가 사용자에게 되묻는 경우 포함), 완료는 관리자 검증 후, 중간 보고 접기 목록, 실패 2번·멈춤 알림.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-supervise-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home'])fs.mkdirSync(path.join(root,dir));
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath}));
fs.writeFileSync(path.join(root,'local/settings.json'),JSON.stringify({agentHosts:false}));
const rulesFile=path.join(root,'rules.json'), promptLog=path.join(root,'prompts.jsonl');
// 시험이 정한 규칙(세션 + 프롬프트에 든 표시)을 한 번씩 써서 답한다.
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
const fs=require('node:fs');
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});
exports.discoverModels=async()=>[];
exports.cliCommand=()=>null;
exports.runCodex=async(project,prompt,session)=>{
  const p=String(prompt);
  fs.appendFileSync(${JSON.stringify(promptLog)},JSON.stringify({session,prompt:p})+'\\n');
  const rules=JSON.parse(fs.readFileSync(${JSON.stringify(rulesFile)},'utf8'));
  const i=rules.findIndex(r=>r.session===session&&p.includes(r.match));
  if(i<0){
    // 묶어 맡기기의 의견·조율 턴 기본 답.
    if(p.includes('answer with the JSON only'))return {id:session,reply:'{"note":"각자 맡은 파일만 합니다","files":[],"work":true}'};
    if(p.includes('Independent opinion phase'))return {id:session,reply:'의견: 나눠서 합니다.'};
    return {id:session,reply:'[[AGENT_ROOM_NO_REPLY]]'};
  }
  const [rule]=rules.splice(i,1);
  fs.writeFileSync(${JSON.stringify(rulesFile)},JSON.stringify(rules));
  if(rule.sleep)await new Promise(r=>setTimeout(r,rule.sleep));
  if(rule.fail)throw Object.assign(Error('mock failure'),{cliCode:'cli_error'});
  const task=(p.match(/\\[작업 #(\\d+)/)||p.match(/작업 #(\\d+)/)||[])[1];
  return {id:session,reply:rule.reply.replace('{task}',task||'')};
};
`);
fs.writeFileSync(rulesFile,'[]');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,AGENT_ROOM_STALL_MS:'4000',USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home')};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,db,errors='';
async function until(check,label,ms=45000){const end=Date.now()+ms;while(Date.now()<end){const v=await check();if(v)return v;await sleep(200);}
  throw Error('Timed out: '+label+'\n'+errors.slice(-2000)+'\n'+JSON.stringify(db?.prepare('SELECT d.seq,mem.name,d.state,d.priority,substr(m.body,1,80) b FROM deliveries d JOIN messages m ON m.seq=d.seq JOIN members mem ON mem.id=d.member ORDER BY d.seq DESC LIMIT 12').all(),null,1));}
async function control(body){
  const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
  const r=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});
  const data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data;
}
const state=async()=>(await fetch(config.url+'/state',{headers:{Authorization:'Bearer '+config.token}})).json();
const one=(sql,...a)=>db.prepare(sql).get(...a);
const all=(sql,...a)=>db.prepare(sql).all(...a);
const run=(sql,...a)=>db.prepare(sql).run(...a);
const rule=(...rules)=>fs.writeFileSync(rulesFile,JSON.stringify([...JSON.parse(fs.readFileSync(rulesFile,'utf8')),...rules]));
const prompts=session=>fs.readFileSync(promptLog,'utf8').trim().split('\n').map(JSON.parse).filter(p=>p.session===session);

async function makeRoom(name){
  const before=new Set((await state()).rooms.map(r=>r.id));
  await control({action:'create',name,mode:'supervised'});
  return (await state()).rooms.find(r=>!before.has(r.id)).id;
}
function addAgent(room,name,provider){
  const id=randomUUID();
  run("INSERT INTO members(id,room,name,state) VALUES(?,?,?,'approved')",id,room,name);
  run('INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,?,?,?)',id,root,provider,'thread-'+name,'dev');
  return id;
}
const managerOf=async room=>(await state()).ranking.find(r=>r.room===room)?.supervisor??null;
const messageLike=(room,text)=>one('SELECT seq,author,body,request,recipient FROM messages WHERE room=? AND body LIKE ? ORDER BY seq DESC LIMIT 1',room,'%'+text+'%');
const delivery=(seq,member)=>one('SELECT state,priority FROM deliveries WHERE seq=? AND member=?',seq,member);

async function main(){
  hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
  hub.stderr.on('data',p=>errors+=p);
  config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json');
  db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');

  // 1. 관리자 선정
  const room=await makeRoom('managed');
  const worker=addAgent(room,'일꾼','codex');
  assert.equal(await managerOf(room),worker,'계열 제한 없이 남은 에이전트를 자동 관리자 후보로 쓴다');
  const sonnet=addAgent(room,'소네트 5.5','codex');
  assert.equal(await managerOf(room),sonnet,'모델 계열과 무관하게 소네트 순위를 적용');
  const hydrogen=addAgent(room,'수소 4','agy');
  assert.equal(await managerOf(room),sonnet,'소네트와 수소는 같은 순위여서 먼저 등록된 에이전트가 유지');
  const neon=addAgent(room,'네온 4','claude');
  assert.equal(await managerOf(room),neon,'네온이 수소·소네트보다 높은 우선순위');
  const opus=addAgent(room,'오퍼스 5.5','agy');
  assert.equal(await managerOf(room),opus,'오퍼스가 최우선이며 공급자 종류는 무관');
  run('UPDATE members SET paused=1 WHERE id=?',opus);
  assert.equal(await managerOf(room),neon,'일시정지된 최우선 후보를 건너뛰고 다음 순위로 인계');
  await control({action:'room_ranking',room,mode:'supervised',mainMember:worker});
  assert.equal(await managerOf(room),worker,'직접 지정은 자동 순위보다 우선');
  run('UPDATE members SET paused=1 WHERE id=?',worker);
  assert.equal(await managerOf(room),neon,'수동 지정 관리자가 멈추면 다음 자동 순위로 인계');
  await control({action:'room_ranking',room,mode:'supervised',mainMember:null});
  assert.equal(await managerOf(room),neon);
  run('UPDATE members SET paused=1 WHERE id=?',neon);
  run('UPDATE members SET paused=1 WHERE id=?',sonnet);
  run('UPDATE members SET paused=1 WHERE id=?',hydrogen);
  run('UPDATE members SET paused=0 WHERE id=?',worker);
  assert.equal(await managerOf(room),worker,'상위 순위가 모두 사용 불가하면 계열에 관계없이 다음 후보');
  run('UPDATE members SET paused=1 WHERE id=?',worker);
  const boss=addAgent(room,'관리','claude');
  assert.equal(await managerOf(room),boss,'기존 라우팅 시나리오용으로 남은 후보를 관리자에 둔다');
  run('UPDATE members SET paused=0 WHERE id=?',worker);
  await control({action:'room_ranking',room,mode:'supervised',mainMember:boss});
  run('UPDATE members SET paused=0 WHERE id=?',opus);
  fs.writeFileSync(path.join(root,'local/limits-claude.json'),JSON.stringify({provider:'claude',windows:{five_hour:{utilization:1,resets_at:Math.floor(Date.now()/1000)+3600}}}));
  assert.equal(await managerOf(room),opus,'한도에 걸린 수동 관리자와 같은 제공자 후보를 건너뛰고 다음 순위로 인계');
  fs.unlinkSync(path.join(root,'local/limits-claude.json'));
  assert.equal(await managerOf(room),boss,'한도 복구 뒤 수동으로 지정한 관리자가 다시 우선');
  console.log('pass: manager selection');

  // 2. 라우팅 · 위임 · 질문 가로채기 · 검증
  rule({session:'thread-관리',match:'SV-REQ',reply:'[[DELEGATE:일꾼|SV-TASK 색을 칠하기|a.txt|칠해짐]]\n맡겼어요.'},
    {session:'thread-일꾼',match:'SV-TASK',reply:'[[ASK_USER: {"question":"Q-COLOR 무슨 색?","options":["빨강","파랑"]}]]'},
    {session:'thread-관리',match:'Q-COLOR',reply:'BOSS-ANSWER 빨강으로 하세요.'},
    {session:'thread-일꾼',match:'BOSS-ANSWER',reply:'[[HANDOFF_COMPLETE:1]]\nWORKER-REPORT 빨강으로 칠했어요.'},
    {session:'thread-관리',match:'[검증 요청]',reply:'[[HANDOFF_COMPLETE:1]]\nVERIFIED 확인했어요.'});
  await control({action:'user_message',room,text:'SV-REQ 색 칠해 줘'});
  const request=messageLike(room,'SV-REQ');
  assert.ok(delivery(request.seq,boss).priority>=1,'사용자 메시지는 관리자에게');
  assert.equal(delivery(request.seq,worker).state,'context_only','일꾼은 참고만');
  await until(()=>one('SELECT verifier FROM handoff_tasks WHERE room=?',room),'task created');
  assert.equal(one('SELECT verifier FROM handoff_tasks WHERE room=?',room).verifier,boss,'검증자는 관리자');
  const question=await until(()=>messageLike(room,'[일꾼 질문'),'question to manager');
  assert.equal(question.author,worker);
  await until(()=>messageLike(room,'VERIFIED'),'verification');
  assert.equal(one('SELECT status FROM handoff_tasks WHERE room=?',room).status,'done');
  assert.equal(all('SELECT * FROM agent_questions WHERE room=?',room).length,0,'일꾼 질문이 사용자 카드가 되면 안 된다');
  assert.ok(delivery(messageLike(room,'BOSS-ANSWER').seq,worker).priority>=1,'관리자의 답은 일꾼에게');
  assert.match(prompts('thread-관리')[0].prompt,/You are the MANAGER/);
  assert.match(prompts('thread-일꾼')[0].prompt,/Do not ask the user directly/);
  console.log('pass: routing, delegation to any worker, question to manager, manager verification');

  // 3. 담당이 스스로 끝냈다고 해도 검증 요청이 된다
  run("INSERT INTO handoff_tasks(room,title,summary,next,owner,status,revision,updated,mesh_uid) VALUES(?,'스스로 닫기','','x',?,'open',1,?,lower(hex(randomblob(16))))",room,worker,new Date().toISOString());
  const selfTask=one("SELECT id FROM handoff_tasks WHERE room=? AND title='스스로 닫기'",room).id;
  rule({session:'thread-일꾼',match:'SELF-CLOSE',reply:'[[HANDOFF_COMPLETE:'+selfTask+']]\n끝냈어요.'});
  await control({action:'user_message',room,to:worker,text:'SELF-CLOSE'});
  await until(()=>one('SELECT status FROM handoff_tasks WHERE id=?',selfTask).status==='verifying','self completion becomes verification');
  assert.equal(one('SELECT verifier FROM handoff_tasks WHERE id=?',selfTask).verifier,boss);
  run("UPDATE handoff_tasks SET status='done' WHERE id=?",selfTask);
  console.log('pass: worker completion becomes a verification request');

  // 4. 관리자가 사용자에게 되묻는 경우: 사용자 답을 받은 관리자의 답이 일꾼에게 간다
  rule({session:'thread-관리',match:'SV2-REQ',reply:'[[DELEGATE:일꾼|SV2-TASK 크기 정하기|b.txt|정해짐]]\n맡겼어요.'},
    {session:'thread-일꾼',match:'SV2-TASK',reply:'[[ASK_USER: {"question":"Q2-SIZE 크기는?","type":"free"}]]'},
    {session:'thread-관리',match:'Q2-SIZE',reply:'[[ASK_USER: {"question":"USER-Q 어느 크기로 할까요?","options":["크게","작게"]}]]'});
  await control({action:'user_message',room,text:'SV2-REQ'});
  const card=await until(()=>one('SELECT id,member FROM agent_questions WHERE room=? AND answered IS NULL',room),'manager asks the user');
  assert.equal(card.member,boss);
  rule({session:'thread-관리',match:'답변: 크게',reply:'RELAY-BIG 크게 하세요.'},{session:'thread-일꾼',match:'RELAY-BIG',reply:'GOT-BIG'});
  await control({action:'answer_question',room,id:card.id,answer:'크게'});
  await until(()=>messageLike(room,'GOT-BIG'),'answer relayed to worker');
  console.log('pass: escalated question comes back to the worker');

  // 5. 사용자가 일꾼에게만 보낸 대화의 질문은 그대로 사용자 카드
  rule({session:'thread-일꾼',match:'PRIVATE-REQ',reply:'[[ASK_USER: {"question":"Q-PRIVATE?","type":"ox"}]]'});
  await control({action:'user_message',room,to:worker,text:'PRIVATE-REQ'});
  await until(()=>one("SELECT 1 FROM agent_questions WHERE room=? AND member=? AND question='Q-PRIVATE?'",room,worker),'private question stays a card');
  assert.equal(messageLike(room,'[일꾼 질문%Q-PRIVATE'),undefined);
  console.log('pass: private conversation questions stay with the user');

  // 6. 중간 보고는 일꾼 것도 접지 않는다(#9200): 접기 목록은 늘 비어 있다
  const interim=author=>Number(run('INSERT INTO messages(room,author,request,body,created) VALUES(?,?,?,?,?)',room,author,'interim:'+randomUUID(),'중간',new Date().toISOString()).lastInsertRowid);
  const workerNote=interim(worker), bossNote=interim(boss);
  const folded=(await state()).ranking.find(r=>r.room===room).folded;
  assert.ok(!folded.includes(workerNote)&&!folded.includes(bossNote));
  const pcSrc=fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
  assert.ok(pcSrc.includes("if(m.authorKind==='task'&&!m.retracted&&!progressMsg){")&&pcSrc.includes("}else if(foldedInterim.has(m.seq)&&!m.retracted&&!progressMsg){")&&pcSrc.includes("}else if(!m.retracted&&!progressMsg&&/^system:"),'PC: progress reports stay open in temporary-worker, managed-room and collab branches (#9200)');
  console.log('pass: worker interim notes are not folded (#9200)');

  // 7. 실패 2번 → 관리자에게 한 번 알림
  const alerts=()=>all("SELECT body FROM messages WHERE room=? AND author=?",room,'system:supervise:'+room);
  run("INSERT INTO handoff_tasks(room,title,summary,next,owner,status,revision,updated,mesh_uid) VALUES(?,'실패 작업','','x',?,'open',1,?,lower(hex(randomblob(16))))",room,worker,new Date().toISOString());
  const fail=async n=>{
    rule({session:'thread-일꾼',match:'FAIL-'+n,fail:true});
    await control({action:'user_message',room,to:worker,text:'FAIL-'+n});
    await until(()=>!JSON.parse(fs.readFileSync(rulesFile,'utf8')).some(r=>r.match==='FAIL-'+n),'failing turn '+n+' ran');
    const seq=messageLike(room,'FAIL-'+n).seq;
    await until(()=>['failed','queued'].includes(delivery(seq,worker)?.state),'failure '+n+' recorded');
  };
  // 같은 오류가 반복되면 허브가 그 에이전트를 잠시 쉬게 하므로, 에이전트 설정 저장으로 풀고 다음 시험을 잇는다.
  const wake=async()=>{
    run('UPDATE cli_sessions SET last_cli_error=NULL WHERE member=?',worker);
    await control({action:'edit_agent',room,participant:worker});
  };
  await fail(1);
  assert.equal(alerts().length,0,'한 번 실패로는 알리지 않는다');
  await wake();
  await fail(2);
  await until(()=>alerts().some(m=>m.body.includes('실패가 2번')),'failure alert');
  await wake();
  await fail(3);
  await wake();
  assert.equal(alerts().filter(m=>m.body.includes('실패 작업')).length,1,'작업마다 한 번');
  console.log('pass: two failures alert the manager once');

  // 8. 진전 없는 턴 → 관리자에게 알림
  run("UPDATE handoff_tasks SET status='done' WHERE room=?",room);
  rule({session:'thread-일꾼',match:'SLOW-REQ',sleep:12000,reply:'SLOW-DONE'});
  await control({action:'user_message',room,to:worker,text:'SLOW-REQ'});
  await until(()=>alerts().some(m=>m.body.includes('진전이 없어요')),'stall alert');
  await until(()=>messageLike(room,'SLOW-DONE'),'slow turn ends');
  assert.equal(alerts().filter(m=>m.body.includes('진전이 없어요')).length,1);
  console.log('pass: stalled worker turn alerts the manager once');
  // 9. 맡긴 작업 고치기·취소
  const other=await (async()=>{const id=addAgent(room,'둘째','codex');return id;})();
  rule({session:'thread-일꾼',match:'RV-TASK',reply:'[[AGENT_ROOM_NO_REPLY]]'});
  run('UPDATE members SET paused=1 WHERE id=?',worker);
  rule({session:'thread-관리',match:'RV-REQ',reply:'맡길게요.'});
  const taskId=Number(run("INSERT INTO handoff_tasks(room,title,summary,next,owner,verifier,status,revision,updated,mesh_uid) VALUES(?,'RV-TASK','','RV-TASK 처음 지시',?,?,'open',1,?,lower(hex(randomblob(16))))",room,worker,boss,new Date().toISOString()).lastInsertRowid);
  run('UPDATE members SET paused=0 WHERE id=?',worker);
  rule({session:'thread-관리',match:'RV-GO',reply:'[[REVISE:'+taskId+'|RV-NEW 파란색으로|c.txt|-|둘째]]\n[[REVISE:999|x|-|-|-]]\n고쳤어요.'},
    {session:'thread-둘째',match:'RV-NEW',reply:'RV-GOT'});
  await control({action:'user_message',room,text:'RV-GO'});
  await until(()=>messageLike(room,'RV-GOT'),'new owner receives the revised task');
  const revised=one('SELECT * FROM handoff_tasks WHERE id=?',taskId);
  assert.deepEqual([revised.owner,revised.files,revised.next,revised.status],[other,'c.txt','RV-NEW 파란색으로','open']);
  assert.ok(messageLike(room,'작업 #'+taskId+' 회수'),'옛 담당에게 회수 알림');
  assert.ok(messageLike(room,'REVISE 실패'),'없는 작업은 실패를 알린다');
  rule({session:'thread-관리',match:'CANCEL-GO',reply:'[[CANCEL_TASK:'+taskId+'|필요 없어짐]]\n취소했어요.'});
  await control({action:'user_message',room,text:'CANCEL-GO'});
  await until(()=>one('SELECT status FROM handoff_tasks WHERE id=?',taskId).status==='done','cancelled');
  assert.match(one('SELECT title FROM handoff_tasks WHERE id=?',taskId).title,/^\[취소\]/);
  assert.ok(delivery(messageLike(room,'작업 #'+taskId+' 취소').seq,other),'담당에게 취소 전달');
  console.log('pass: manager revises, reassigns and cancels a task');

  // 10. 담당 추천: 맥락이 있는 일꾼이 위로
  await until(async()=>!(await state()).members.some(m=>m.room===room&&m.busy),'everyone idle');
  run("UPDATE handoff_tasks SET status='done' WHERE room=?",room);
  run("INSERT INTO handoff_tasks(room,title,summary,next,owner,status,revision,updated,mesh_uid,files) VALUES(?,'결제 화면 정리','','결제 화면 버튼 정리',?,'done',1,?,lower(hex(randomblob(16))),'pay.html')",room,other,new Date().toISOString());
  rule({session:'thread-관리',match:'REC-REQ',reply:'추천 확인'});
  await control({action:'user_message',room,text:'REC-REQ 결제 화면 버튼을 pay.html에서 다시 고쳐'});
  await until(()=>messageLike(room,'추천 확인'),'manager turn');
  const advice=prompts('thread-관리').findLast(p=>p.prompt.includes('REC-REQ')).prompt;
  assert.match(advice,/Assignee suggestions[^\n]*1\) 둘째 \d+점 — 비슷한 작업/);
  console.log('pass: assignee suggestions favour prior context');

  // 11. 담당 붙이기: 사용자 메시지가 담당에게 가고, 끝나면 관리자에게 돌아온다
  rule({session:'thread-관리',match:'AT-REQ',reply:'[[ATTACH:둘째|AT-JOB 색 맞추며 확인]]\n붙였어요.'},
    {session:'thread-둘째',match:'AT-JOB',reply:'AT-HELLO 어떤 색부터 볼까요?'});
  await control({action:'user_message',room,text:'AT-REQ'});
  await until(()=>messageLike(room,'AT-HELLO'),'attached worker greets');
  assert.equal((await state()).ranking.find(r=>r.room===room).attached?.id,other);
  const noWake=messageLike(room,'AT-HELLO');
  assert.notEqual(delivery(noWake.seq,boss)?.state,'queued','붙은 담당의 답은 관리자를 깨우지 않는다');
  rule({session:'thread-둘째',match:'PING-1',reply:'[[ASK_USER: {"question":"Q-ATT 더 진하게?","type":"ox"}]]'});
  await control({action:'user_message',room,text:'PING-1 파란색'});
  const ping=messageLike(room,'PING-1');
  assert.ok(delivery(ping.seq,other).priority>=1);
  assert.equal(delivery(ping.seq,boss).state,'context_only');
  await until(()=>one("SELECT 1 FROM agent_questions WHERE room=? AND member=? AND question='Q-ATT 더 진하게?'",room,other),'attached worker asks the user directly');
  rule({session:'thread-둘째',match:'PING-2',reply:'[[DETACH:AT-SUMMARY 파란색 진하게로 확정]]\n마칠게요.'},
    {session:'thread-관리',match:'AT-SUMMARY',reply:'AT-BACK 확인했어요.'});
  await control({action:'user_message',room,text:'PING-2 끝'});
  await until(()=>messageLike(room,'AT-BACK'),'manager takes over again');
  assert.equal((await state()).ranking.find(r=>r.room===room).attached,null);
  rule({session:'thread-관리',match:'AT2-REQ',reply:'[[ATTACH:둘째|AT2-JOB]]\n다시 붙였어요.'},{session:'thread-둘째',match:'AT2-JOB',reply:'AT2-HELLO'},{session:'thread-관리',match:'/관리자 이제',reply:'AT2-BACK'});
  await control({action:'user_message',room,text:'AT2-REQ'});
  await until(()=>messageLike(room,'AT2-HELLO'),'attached again');
  await control({action:'user_message',room,text:'/관리자 이제 돌아와'});
  await until(()=>messageLike(room,'AT2-BACK'),'user returns to manager');
  assert.equal((await state()).ranking.find(r=>r.room===room).attached,null);
  console.log('pass: attach a worker to the user and hand back');

  // 12. 묶어 맡기기: 고른 일꾼들만 조율하고 각자 작업을 맡는다
  run('UPDATE members SET paused=0 WHERE id IN (?,?)',worker,other);
  run("UPDATE handoff_tasks SET status='done' WHERE room=?",room);
  const extra=addAgent(room,'셋째','codex');
  rule({session:'thread-관리',match:'GR-REQ',reply:'[[DELEGATE:일꾼+둘째|GR-TASK 함께 정리|d.txt|정리됨]]\n묶어 맡겼어요.'});
  rule({session:'thread-일꾼',match:'Coordination is complete',reply:'GR-REPORT 맡은 부분을 끝냈어요.'});
  await control({action:'user_message',room,text:'GR-REQ'});
  const flow=await until(()=>one("SELECT seq FROM messages WHERE room=? AND request LIKE 'agent-flow:work:%'",room),'group flow started');
  await until(()=>all('SELECT owner,verifier FROM handoff_tasks WHERE job_seq=?',flow.seq).length===2,'both workers get their part',90000);
  const parts=all('SELECT owner,verifier FROM handoff_tasks WHERE job_seq=?',flow.seq);
  assert.deepEqual(parts.map(t=>t.owner).sort(),[worker,other].sort());
  assert.ok(parts.every(t=>t.verifier===boss));
  assert.equal(delivery(flow.seq,extra),undefined,'고르지 않은 일꾼은 참여하지 않는다');
  const report=await until(()=>messageLike(room,'GR-REPORT'),'worker reports');
  await until(()=>delivery(report.seq,boss)?.priority>=1,'the report wakes the manager');
  console.log('pass: group delegation runs a coordinated job with only the chosen workers');
  console.log('Passed: supervise mode scenarios.');
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  db?.close();
  if(hub&&hub.exitCode===null){const closed=once(hub,'exit');hub.kill();await closed;}
  try{removeTempRoot(root);}catch{}
});

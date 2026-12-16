'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 협업 작업 묶음(collab jobs)을 임시 허브와 모의 CLI로 확인한다. 실행: node job-flow-test.cjs (약 2분)
// 작업과 전달 상태는 임시 DB에 직접 넣고, 재배정·정리 턴은 허브가 실제로 실행한다.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-jobs-'));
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
  const fixture=${JSON.stringify(path.join(root,'delegation-fixture.json'))};
  if(fs.existsSync(fixture)){
    const test=JSON.parse(fs.readFileSync(fixture,'utf8'));
    if(session===test.session&&prompt.includes(test.marker)){
      fs.unlinkSync(fixture);
      return {id:session,reply:'[[DELEGATE:ChildOne|First task|first.txt|Report first]]\\n[[DELEGATE:ChildTwo|Second task|second.txt|Report second]]\\nDelegated two tasks.'};
    }
  }
  return {id:session||'mock-thread',reply:'모의 답 '+process.hrtime.bigint()};
};
`);

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home')};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,db,errors='';

// 기본 45초: 허브의 묶음 검사는 5초 주기라, 배포 중 다른 시험과 겹쳐 PC가 바쁠 때도 몇 주기는 기다린다.
async function until(check,label,ms=45000){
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
async function stopHub(){
  if(!hub||hub.exitCode!==null)return;
  const closed=once(hub,'exit');hub.kill();await closed;
}
async function control(body){
  const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
  const response=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});
  const data=await response.json();
  assert.equal(response.status,200,JSON.stringify(data));
  return data;
}
const state=async()=>(await fetch(config.url+'/state',{headers:{Authorization:'Bearer '+config.token}})).json();
const jobOf=async seq=>(await state()).jobs?.find(job=>job.id===seq);
const all=(sql,...args)=>db.prepare(sql).all(...args);
const one=(sql,...args)=>db.prepare(sql).get(...args);
const run=(sql,...args)=>db.prepare(sql).run(...args);

async function makeRoom(name){
  const before=new Set((await state()).rooms.map(room=>room.id));
  await control({action:'create',name});
  return (await state()).rooms.find(room=>!before.has(room.id)).id;
}
function addAgent(room,name,provider='codex'){
  const id=randomUUID();
  run("INSERT INTO members(id,room,name,state) VALUES(?,?,?,'approved')",id,room,name);
  run('INSERT INTO cli_sessions(member,project,provider,thread) VALUES(?,?,?,?)',id,root,provider,'thread-'+id);
  return id;
}
function addMessage(room,body,{recipient=null,request=randomUUID()}={}){
  run("INSERT OR IGNORE INTO members(id,room,name,state) VALUES(?,?,'나','human')",'human:'+room,room);
  return Number(run('INSERT INTO messages(room,author,request,body,created,recipient) VALUES(?,?,?,?,?,?)',room,'human:'+room,request,body,new Date().toISOString(),recipient).lastInsertRowid);
}
// delivery: 'done'(작업 완료), 'offered'(아직 안 끝남), 그 밖은 담당의 실행 전달 상태
function addTask(job,room,owner,delivery,files=''){
  const status=delivery==='done'||delivery==='offered'?delivery:'open';
  let execution=null;
  if(status==='open'){
    execution=addMessage(room,'실행 지시 '+randomUUID(),{recipient:owner});
    run('INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,?,1)',execution,owner,delivery);
  }
  return Number(run(`INSERT INTO handoff_tasks(room,title,summary,next,owner,status,revision,updated,files,mesh_uid,execution_seq,execution_member,job_seq)
    VALUES(?,'할 일','','이어서 할 일',?,?,1,?,?,lower(hex(randomblob(16))),?,?,?)`,room,owner,status,new Date().toISOString(),files,execution,execution?owner:null,job).lastInsertRowid);
}
// 허브가 중간 상태를 보지 않도록 한 묶음은 한 트랜잭션으로 넣는다.
function seed(build){
  db.exec('BEGIN IMMEDIATE');
  try{const result=build();db.exec('COMMIT');return result;}
  catch(error){db.exec('ROLLBACK');throw error;}
}
const summaries=seq=>all('SELECT seq,body,recipient FROM messages WHERE request=?','job-summary:'+seq);
const reassignments=task=>all('SELECT seq,body,recipient FROM messages WHERE request=?','job-reassign:'+task);
const prompts=()=>fs.existsSync(promptLog)?fs.readFileSync(promptLog,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];
function setClaudeQuota(exhausted){
  const file=path.join(root,'local/limits-claude.json');
  if(!exhausted)return fs.rmSync(file,{force:true});
  fs.writeFileSync(file,JSON.stringify({provider:'claude',updated:new Date().toISOString(),windows:{five_hour:{utilization:1,resets_at:new Date(Date.now()+3600000).toISOString()}}}));
}

const failures=[];
async function scenario(label,body){
  try{await body();console.log('Passed: '+label);}
  catch(error){
    failures.push(label);
    // 실패 원인을 가릴 수 있게 허브가 살아 있는지와 허브 오류 출력 끝부분을 함께 남긴다.
    console.error('FAILED: '+label+'\n'+(error.stack||error)+'\n[hub '+(hub?.exitCode===null?'alive':'exited code='+hub?.exitCode)+'] '+errors.slice(-1500));
  }
}

async function main(){
  try{
    await startHub();
    db=new DatabaseSync(path.join(root,'local/rooms.db'));
    db.exec('PRAGMA busy_timeout=5000');

    await scenario('공개 사용자 요청과 실제 DELEGATE 처리로 협업 작업이 생성되고 완료됨',async()=>{
      const room=await makeRoom('jobs-delegate'),parent=addAgent(room,'Parent');
      const children=[addAgent(room,'ChildOne'),addAgent(room,'ChildTwo')];
      for(const child of children)run('UPDATE members SET parent=? WHERE id=?',parent,child);
      const marker='collab-delegation-fixture-'+randomUUID();
      fs.writeFileSync(path.join(root,'delegation-fixture.json'),JSON.stringify({session:'thread-'+parent,marker}));
      await control({action:'user_message',room,text:marker});
      const {seq}=one('SELECT seq FROM messages WHERE room=? AND body=?',room,marker);
      const job=await until(async()=>{const current=await jobOf(seq);return current?.tasks.length===2&&current;},'delegated job');
      assert.equal(job.status,'running');
      assert.deepEqual(job.tasks.map(t=>t.owner),['ChildOne','ChildTwo']);
      const roomResponse=await fetch(config.url+'/state?room='+encodeURIComponent(room),{headers:{Authorization:'Bearer '+config.token}});
      assert.ok((await roomResponse.json()).jobs.some(entry=>entry.id===seq));
      for(const task of all('SELECT id,revision FROM handoff_tasks WHERE job_seq=?',seq))await control({action:'handoff_complete',room,id:task.id,revision:task.revision});
      const complete=await until(async()=>{const current=await jobOf(seq);return current?.summarySeq&&current;},'delegation completion');
      assert.equal(complete.status,'done');
      assert.equal(summaries(seq).length,1);
    });

    await scenario('한 명이라도 남으면 미완료, 모두 끝나면 정리·태그 한 번(재시작 후에도)',async()=>{
      const room=await makeRoom('jobs-done'),a=addAgent(room,'가'),b=addAgent(room,'나비');
      const {seq,second}=seed(()=>{const seq=addMessage(room,'두 가지를 같이 해줘');addTask(seq,room,a,'done');return {seq,second:addTask(seq,room,b,'offered')};});
      // 고정 시간 뒤 단정하지 않고, 묶음이 실제로 잡힐 때까지 기다린 뒤 한 주기 더 지나도 미완료인지 본다.
      await until(async()=>(await jobOf(seq))?.status==='running','job running');
      await sleep(6500);
      const running=await jobOf(seq);
      assert.equal(running?.status,'running');
      assert.deepEqual(running.tasks.map(task=>task.status),['done','open']);
      assert.equal(summaries(seq).length,0);
      const busySeq=addMessage(room,'Unrelated open task',{recipient:a});
      run("INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,'working',1)",busySeq,a);
      run("UPDATE handoff_tasks SET status='done' WHERE id=?",second);
      const done=await until(async()=>{const job=await jobOf(seq);return job?.status==='done'&&job;},'job done');
      assert.equal(summaries(seq).length,1);
      assert.equal(done.summarySeq,summaries(seq)[0].seq);
      assert.match(summaries(seq)[0].body.split('\n')[0],/^@사용자 /);
      assert.ok(done.doneAt);
      const writer=()=>all('SELECT member,state FROM deliveries WHERE seq=?',done.summarySeq);
      await until(()=>writer().length===1&&writer()[0].state==='answered','summary writer turn');
      assert.equal(writer()[0].member,b,'an idle participant should write the summary while the first participant is busy');
      await stopHub();await startHub();
      await sleep(6500);
      assert.equal(summaries(seq).length,1);
      assert.equal(writer().length,1);
      assert.equal((await jobOf(seq)).summarySeq,done.summarySeq);
    });

    await scenario('한도 소진 작업은 파일 범위를 유지해 한 번만 재배정, 동료 상태가 프롬프트에 들어감',async()=>{
      const room=await makeRoom('jobs-quota'),spent=addAgent(room,'소진이','claude'),peer=addAgent(room,'대타'),other=addAgent(room,'동료');
      addMessage(room,'비밀-지정전송-7731',{recipient:other,request:'dm:'+randomUUID()});
      setClaudeQuota(true);
      const {seq,moved,rest}=seed(()=>{const seq=addMessage(room,'한도 시험 묶음');
        return {seq,moved:addTask(seq,room,spent,'context_only','src/a.js'),rest:addTask(seq,room,other,'offered')};});
      await until(()=>reassignments(moved).length===1,'reassignment');
      const [note]=reassignments(moved);
      assert.equal(note.recipient,peer,'남은 일이 없는 에이전트에게 넘겨야 한다');
      assert.match(note.body,/src\/a\.js/);
      await until(async()=>(await jobOf(seq))?.tasks.find(task=>task.id===moved)?.status==='done','reassigned task done');
      const turn=prompts().find(item=>item.session==='thread-'+peer&&item.prompt.includes('Collaborative job #'+seq));
      assert.ok(turn,'재배정 턴에 묶음 상태가 없다');
      assert.match(turn.prompt,new RegExp('동료 #'+rest+' open'));
      assert.ok(!turn.prompt.includes('비밀-지정전송-7731'),'다른 에이전트에게 보낸 지정 전송이 섞였다');
      assert.equal((await jobOf(seq)).status,'running');
      setClaudeQuota(false);
      await sleep(6500);
      assert.equal(reassignments(moved).length,1);
      assert.equal(one('SELECT owner FROM handoff_tasks WHERE id=?',moved).owner,peer);
      assert.equal(all("SELECT 1 FROM deliveries WHERE member=? AND state IN ('queued','working','submitting','accepted')",spent).length,0,'원래 담당이 같은 일을 다시 실행하면 안 된다');
      run("UPDATE handoff_tasks SET status='done' WHERE id=?",rest);
      await until(async()=>(await jobOf(seq))?.status==='done','quota job done');
      assert.equal(summaries(seq).length,1);
    });

    await scenario('받을 사람이 없으면 완료가 아니라 막힘',async()=>{
      const room=await makeRoom('jobs-nobody'),a=addAgent(room,'소진1','claude'),b=addAgent(room,'소진2','claude');
      setClaudeQuota(true);
      try{
        const {seq,first}=seed(()=>{const seq=addMessage(room,'받을 사람 없는 묶음');const first=addTask(seq,room,a,'context_only');addTask(seq,room,b,'done');return {seq,first};});
        const job=await until(async()=>{const job=await jobOf(seq);return job?.status==='blocked'&&job;},'blocked');
        assert.equal(job.tasks[0].reason,'no_available_agent');
        assert.equal(reassignments(first).length,0);
        assert.equal(summaries(seq).length,0);
      }finally{setClaudeQuota(false);}
    });

    await scenario('일시정지·사용자 질문 대기·철회는 완료 처리하지 않음',async()=>{
      const room=await makeRoom('jobs-hold'),paused=addAgent(room,'멈춤'),asker=addAgent(room,'질문'),free=addAgent(room,'여유');
      run('UPDATE members SET paused=1 WHERE id=?',paused);
      const held=seed(()=>{const seq=addMessage(room,'일시정지 묶음');const task=addTask(seq,room,paused,'queued');addTask(seq,room,free,'done');return {seq,task};});
      const asked=seed(()=>{const seq=addMessage(room,'질문 묶음');const task=addTask(seq,room,asker,'answered');addTask(seq,room,free,'done');
        const columns=all('PRAGMA table_info(agent_questions)');
        const values={member:asker,room,answered:null};
        const needed=columns.filter(c=>c.name in values||c.notnull&&c.dflt_value===null&&!c.pk);
        run('INSERT INTO agent_questions('+needed.map(c=>c.name)+') VALUES('+needed.map(()=>'?')+')',
          ...needed.map(c=>c.name in values?values[c.name]:/INT/i.test(c.type)?seq:randomUUID()));
        return {seq,task};});
      const gone=seed(()=>{const seq=addMessage(room,'철회 묶음');addTask(seq,room,free,'done');addTask(seq,room,asker,'done');run('UPDATE messages SET retracted=? WHERE seq=?',1,seq);return seq;});
      await until(async()=>(await jobOf(held.seq))?.status==='blocked'&&(await jobOf(asked.seq))?.status,'held job blocked');
      await sleep(6000);
      assert.equal((await jobOf(held.seq)).status,'blocked');
      assert.equal((await jobOf(held.seq)).tasks[0].reason,'paused');
      assert.equal(reassignments(held.task).length,0,'일시정지한 일은 넘기지 않는다');
      assert.equal((await jobOf(asked.seq)).status,'running');
      assert.equal(await jobOf(gone),undefined);
      for(const seq of [held.seq,asked.seq,gone])assert.equal(summaries(seq).length,0);
    });

    await scenario('지정 전송에서 생긴 묶음의 내용은 방에 공개되지 않음',async()=>{
      const room=await makeRoom('jobs-private'),a=addAgent(room,'받는이'),b=addAgent(room,'보조');
      const seq=seed(()=>{const seq=addMessage(room,'비밀-묶음-5519 처리해줘',{recipient:a,request:'dm:'+randomUUID()});addTask(seq,room,a,'done');addTask(seq,room,b,'done');return seq;});
      await sleep(7000);
      const leaked=all("SELECT body FROM messages WHERE room=? AND recipient IS NULL AND body LIKE '%비밀-묶음-5519%'",room);
      assert.equal(leaked.length,0,'공개 글에 지정 전송 내용이 실렸다: '+leaked[0]?.body);
    });

    await scenario('CLI 실행 실패는 60초가 지난 뒤 한 번만 재배정',async()=>{
      const room=await makeRoom('jobs-failed'),broken=addAgent(room,'실패'),peer=addAgent(room,'구원');
      const started=Date.now();
      const {seq,task}=seed(()=>{const seq=addMessage(room,'실패 시험 묶음');const task=addTask(seq,room,broken,'failed','src/b.js');addTask(seq,room,peer,'done');return {seq,task};});
      await sleep(30000);
      assert.equal(reassignments(task).length,0,'유예 시간 전에 넘겼다');
      assert.notEqual((await jobOf(seq)).status,'done');
      await until(()=>reassignments(task).length===1,'failed reassignment',80000);
      assert.ok(Date.now()-started>=60000);
      assert.match(reassignments(task)[0].body,/src\/b\.js/);
      await until(async()=>(await jobOf(seq))?.status==='done','failed job done');
      assert.equal(reassignments(task).length,1);
      assert.equal(summaries(seq).length,1);
    });
  }finally{
    db?.close();
    await stopHub();
    await sleep(500);
    try{removeTempRoot(root);}catch{}
  }
  if(failures.length){console.error('\n실패 '+failures.length+'건: '+failures.join(' / '));process.exitCode=1;}
  else console.log('Passed: all collaborative job flows.');
}

main().catch(error=>{console.error(error);process.exitCode=1;});

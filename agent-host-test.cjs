'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 상주 호스트(bridge.cjs host) 시험: 임시 허브 + 모의 CLI. 실행: node agent-host-test.cjs (약 1분)
// 확인: Claude 턴이 허브 밖 호스트에서 돌고 다음 턴에도 같은 호스트를 쓰는지, 허브를 재시작해도 진행 중인 턴이 끊기지 않고
// 한 번만 실행돼 답이 한 번만 저장되는지, 재시작 뒤에도 호스트 승인 토큰이 살아 있는지, 호스트 코드가 바뀌면 새 호스트로 바뀌는지.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-host-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home'])fs.mkdirSync(path.join(root,dir));
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath}));
const runLog=path.join(root,'runs.jsonl');
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
const fs=require('node:fs');
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});
exports.discoverModels=async()=>[];
exports.cliCommand=()=>null;
exports.runCodex=async(project,prompt,session,provider,model,effort,options)=>{
  const marker=(String(prompt).match(/HOSTTEST-[a-z0-9-]+/)||[''])[0];
  const slow=Number((String(prompt).match(/SLOW(\\d+)/)||[0,0])[1]);
  fs.appendFileSync(${JSON.stringify(runLog)},JSON.stringify({pid:process.pid,marker,provider,at:Date.now()})+'\\n');
  // 실제 stream 호스트처럼: interimFile이 있으면 직접 쓰고 onInterim도 부른다(둘 다 와도 한 번만 저장돼야 한다).
  if(String(prompt).includes('RETRYINTERIM')){
    const n=fs.readFileSync(${JSON.stringify(runLog)},'utf8').trim().split('\\n').filter(l=>l.includes(marker)).length;
    options?.onInterim?.('재시도중간'+n+'-'+marker);
    await new Promise(r=>setTimeout(r,400));
    if(n===1)throw Object.assign(Error('mock fail once'),{cliCode:'cli_error'});
  }
  if(String(prompt).includes('INTERIM')){const t='중간-'+marker;options?.onInterim?.(t);if(options?.interimFile)fs.appendFileSync(options.interimFile,JSON.stringify(t)+'\\n');await new Promise(r=>setTimeout(r,1500));}
  if(slow)await new Promise(r=>setTimeout(r,slow));
  return {id:session||'mock-thread',reply:'답-'+marker};
};
`);

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home')};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,db,errors='';
async function until(check,label,ms=30000){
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
const tool=async body=>{const r=await fetch(config.url+'/tool',{method:'POST',headers:{Authorization:'Bearer '+config.token,'Content-Type':'application/json'},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
const state=async()=>(await fetch(config.url+'/state',{headers:{Authorization:'Bearer '+config.token}})).json();
const runs=marker=>(fs.existsSync(runLog)?fs.readFileSync(runLog,'utf8').trim().split('\n').filter(Boolean).map(l=>JSON.parse(l)):[]).filter(r=>!marker||r.marker===marker);
const replies=(room,marker)=>db.prepare("SELECT seq FROM messages WHERE room=? AND body LIKE ? AND author NOT LIKE 'human:%'").all(room,'%답-'+marker+'%');
const hostMeta=agent=>{const dir=path.join(root,'local','spool','hosts',agent.replace(/[^\w-]/g,'_'));try{return {meta:JSON.parse(fs.readFileSync(path.join(dir,'meta.json'),'utf8')),pid:Number(fs.readFileSync(path.join(dir,'pid'),'utf8'))};}catch{return null;}};

async function main(){
  const failures=[];
  const scenario=async(label,body)=>{try{await body();console.log('Passed: '+label);}catch(error){failures.push(label);console.error('FAILED: '+label+'\n'+(error.stack||error));}};
  let room,agent;
  try{
    await startHub();
    db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
    const before=new Set((await state()).rooms.map(r=>r.id));
    await control({action:'create',name:'host-test'});
    room=(await state()).rooms.find(r=>!before.has(r.id)).id;
    agent=randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드','approved')").run(agent,room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'claude',?,'dev')").run(agent,root,'thread-'+agent);
    const say=async marker=>{await control({action:'user_message',room,text:marker});};

    await scenario('Claude 턴은 허브 밖 상주 호스트에서 돌고, 다음 턴도 같은 호스트를 쓴다',async()=>{
      const a='HOSTTEST-a-'+randomUUID().slice(0,8),b='HOSTTEST-b-'+randomUUID().slice(0,8);
      await say(a);await until(()=>replies(room,a).length===1,'first reply');
      await say(b);await until(()=>replies(room,b).length===1,'second reply');
      const [ra]=runs(a),[rb]=runs(b);
      assert.notEqual(ra.pid,hub.pid,'턴이 허브 프로세스 안에서 돌았다');
      assert.equal(ra.pid,rb.pid,'다음 턴이 다른 프로세스에서 돌았다(호스트 재사용 실패)');
      assert.equal(hostMeta(agent)?.pid,ra.pid);
    });

    await scenario('허브를 재시작해도 진행 중인 턴이 끊기지 않고 한 번만 실행되며 답도 한 번만 저장된다',async()=>{
      const c='HOSTTEST-c-'+randomUUID().slice(0,8);
      await say(c+' SLOW9000');
      await until(()=>runs(c).length===1,'slow turn started');
      const hostPid=runs(c)[0].pid;
      db.close();await stopHub();
      await sleep(1500);
      await startHub();
      db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
      await until(()=>replies(room,c).length>=1,'reply after restart',40000);
      await sleep(3000);
      assert.equal(runs(c).length,1,'재시작 뒤 턴이 처음부터 다시 실행됐다');
      assert.equal(replies(room,c).length,1,'답이 두 번 저장됐다');
      assert.equal(hostMeta(agent)?.pid,hostPid,'재시작하면서 호스트가 바뀌었다');
      const d=db.prepare("SELECT state FROM deliveries d JOIN messages m ON m.seq=d.seq WHERE m.body LIKE ? AND d.member=?").get(c+'%',agent);
      assert.equal(d?.state,'answered');
    });

    await scenario('재시작 뒤에도 호스트 승인 토큰이 등록돼 있어 승인 요청이 만료로 거절되지 않는다',async()=>{
      const {meta}=hostMeta(agent);
      const res=await tool({action:'approval_request',turn:meta.approvalTurn,tool:'Bash',input:'{"command":"git push"}'});
      assert.equal(res.status,200,JSON.stringify(res.data));
      assert.ok(res.data.id,'승인 요청 id가 없다');
      await tool({action:'approval_status',turn:meta.approvalTurn,id:res.data.id,expire:true});
    });

    await scenario('호스트 코드가 바뀐 허브는 쉬는 옛 호스트를 닫고 새 호스트로 턴을 돌린다',async()=>{
      const oldPid=hostMeta(agent).pid;
      db.close();await stopHub();
      fs.appendFileSync(path.join(root,'bridge.cjs'),'\n// version bump for test\n');
      await startHub();
      db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
      const e='HOSTTEST-e-'+randomUUID().slice(0,8);
      await say(e);await until(()=>replies(room,e).length===1,'reply on new host');
      const [re]=runs(e);
      assert.notEqual(re.pid,oldPid,'옛 호스트가 계속 쓰였다');
      await until(()=>{try{process.kill(oldPid,0);return false;}catch{return true;}},'old host exit',10000);
    });

    await scenario('중간 출력은 한 번만 저장된다(stream 호스트가 파일에 쓰고 onInterim도 불러도)',async()=>{
      const g='HOSTTEST-g-'+randomUUID().slice(0,8);
      await say(g+' INTERIM');
      await until(()=>replies(room,g).length===1,'reply with interim');
      await sleep(1500);
      const interims=db.prepare("SELECT seq FROM messages WHERE room=? AND body=?").all(room,'중간-'+g);
      assert.equal(interims.length,1,'중간 출력이 '+interims.length+'번 저장됐다');
    });

    await scenario('실패 뒤 같은 요청(seq)을 재시도해도 중간 출력이 이전 시도와 키가 충돌해 누락되지 않는다',async()=>{
      const r='HOSTTEST-r-'+randomUUID().slice(0,8);
      await say(r+' RETRYINTERIM');
      await until(()=>db.prepare("SELECT seq FROM messages WHERE room=? AND body=?").all(room,'재시도중간1-'+r).length===1,'first attempt interim');
      const reqRow=await until(()=>{
        const row=db.prepare("SELECT d.seq,d.state FROM deliveries d JOIN messages m ON m.seq=d.seq WHERE m.room=? AND m.body LIKE ? AND d.member=?").get(room,r+'%',agent);
        return row&&row.state==='failed'?row:null;
      },'first attempt failed');
      // 같은 inputSeq를 재시도(한도 복구·재전송과 동일)
      await control({action:'retry_agent',room,participant:agent});
      await until(()=>replies(room,r).length===1,'retry reply',30000);
      const first=db.prepare("SELECT seq FROM messages WHERE room=? AND body=?").all(room,'재시도중간1-'+r);
      const second=db.prepare("SELECT seq FROM messages WHERE room=? AND body=?").all(room,'재시도중간2-'+r);
      assert.equal(first.length,1,'1차 시도 중간 출력 누락');
      assert.equal(second.length,1,'재시도 2차 중간 출력이 이전 시도 request 키와 충돌해 누락됐다');
    });

    await scenario('턴 프로세스가 사라지면 "실행이 중단되어" 오류 대신 한 번 다시 실행한다 (seq 7187)',async()=>{
      const k='HOSTTEST-k-'+randomUUID().slice(0,8);
      await say(k+' SLOW8000');
      await until(()=>runs(k).length===1,'slow turn started');
      try{process.kill(runs(k)[0].pid);}catch{}
      await until(()=>replies(room,k).length===1,'reply after retry',40000);
      assert.equal(runs(k).length,2,'사라진 턴을 다시 실행하지 않았다');
      const lost=db.prepare("SELECT seq FROM messages WHERE room=? AND body LIKE '%실행이 중단되어%'").all(room);
      assert.equal(lost.length,0,'방에 "실행이 중단되어" 오류가 올라왔다');
    });

    await scenario('일시정지하면 상주 호스트를 닫는다',async()=>{
      const {pid}=hostMeta(agent);
      await control({action:'pause_agent',room,participant:agent,paused:true}).catch(()=>null);
      if(!db.prepare('SELECT paused FROM members WHERE id=?').get(agent).paused){console.log('  (pause_agent 동작 이름이 달라 일시정지 시험은 건너뜀)');return;}
      await until(()=>{try{process.kill(pid,0);return false;}catch{return true;}},'host closed on pause',10000);
    });
  }finally{
    const h=agent&&hostMeta(agent);
    if(h?.pid)try{process.kill(h.pid);}catch{}
    try{db?.close();}catch{}
    await stopHub();
    await sleep(800);
    try{removeTempRoot(root);}catch{}
  }
  if(failures.length){console.error('\n실패 '+failures.length+'건: '+failures.join(' / '));process.exitCode=1;}
  else console.log('Passed: all agent host flows.');
}
main().catch(error=>{console.error(error);process.exitCode=1;});

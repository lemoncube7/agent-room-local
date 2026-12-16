'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 전체 현황 시험 (작업 #144): 요청별 한 줄 상태·합계·필터, 커밋·버전 연결, 오래된 열린 작업 정리(사용자가 고른 것만 닫힘),
// 판정 없음 → 통과로 처리, 휴대폰용 축소본, 원격(공유 안 된 방) 403, 자동으로 닫는 코드가 없음.
const assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-board-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home','docs/architecture','proj'])fs.mkdirSync(path.join(root,dir),{recursive:true});
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath,agy:process.execPath}));
fs.writeFileSync(path.join(root,'local/settings.json'),JSON.stringify({agentHosts:false}));
const proj=path.join(root,'proj');
const git=(...args)=>execFileSync('git',args,{cwd:proj,windowsHide:true,stdio:'pipe'}).toString().trim();
git('init','-q');git('config','user.email','t@example.com');git('config','user.name','t');git('config','core.autocrlf','false');
fs.writeFileSync(path.join(proj,'a.txt'),'start\n');git('add','.');git('commit','-qm','base');
fs.writeFileSync(path.join(proj,'a.txt'),'two\n');git('add','.');git('commit','-qm','feat: 현황판 첫 구현 (#9001)');
const commitSha=git('rev-parse','--short','HEAD');
fs.mkdirSync(path.join(proj,'docs'),{recursive:true});
fs.writeFileSync(path.join(proj,'docs/improvement-priorities.md'),'# 우선순위\n\n<a id="p1"></a>\n### 1. 현황판 만들기\n**내용과 이유** 요청마다 한 줄로 보여 준다\n**검증 기준** status-board-test.cjs 통과\n관련: #9001\n');

fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});
exports.discoverModels=async()=>[];
exports.cliCommand=()=>null;
exports.runCodex=async()=>({id:'t',reply:'ok',usage:{turns:1,inputTokens:1,outputTokens:1,costUsd:0}});
`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home')};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,db,errors='';
async function until(check,label,ms=25000){
  const end=Date.now()+ms;
  while(Date.now()<end){const v=await check();if(v)return v;await sleep(200);}
  throw Error('Timed out: '+label+'\n'+errors.slice(-2000));
}
const state=async()=>(await fetch(config.url+'/state',{headers:{Authorization:'Bearer '+config.token}})).json();

async function main(){
  try{
    // 0) 자동으로 닫는 곳이 없어야 한다: 모듈에는 타이머·setInterval이 없고, 닫는 길은 cleanupUnits 하나다.
    const modSrc=fs.readFileSync(path.join(root,'status-board.cjs'),'utf8');
    assert(!/setInterval|setTimeout/.test(modSrc),'status-board must not schedule anything');
    const hubSrc=fs.readFileSync(path.join(root,'hub.cjs'),'utf8');
    assert(!/setInterval\([^)]*cleanupStaleUnits/.test(hubSrc),'cleanup must never be timer-driven');

    hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
    hub.stderr.on('data',c=>errors+=c);
    config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json');
    db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
    const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
    const ctl=async(body,ck=cookie)=>{const r=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:ck},body:JSON.stringify(body)});return {status:r.status,data:await r.json().catch(()=>({}))};};
    const before=new Set((await state()).rooms.map(r=>r.id));
    assert.equal((await ctl({action:'create',name:'board-test'})).status,200);
    const room=(await state()).rooms.find(r=>!before.has(r.id)).id;
    db.prepare('UPDATE rooms SET project=? WHERE id=?').run(proj,room);
    const agent=randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'일꾼','approved')").run(agent,room);

    const hoursAgo=h=>new Date(Date.now()-h*3600000).toISOString();
    let n=0;
    const addUnit=({seq,text,age=1,items=[],closed=false,review=null,delivery=null,closing=null})=>{
      db.prepare('INSERT INTO messages(seq,room,author,request,body,created) VALUES(?,?,?,?,?,?)').run(seq,room,'human:'+room,'req-'+(++n),text,hoursAgo(age));
      db.prepare('INSERT INTO work_units(seq,room,kind,checklist,closing,closed_at,created,review) VALUES(?,?,?,?,?,?,?,?)')
        .run(seq,room,'task',JSON.stringify(items),closing,closed?hoursAgo(age):null,hoursAgo(age),review?JSON.stringify(review):null);
      if(delivery)db.prepare('INSERT INTO deliveries(seq,member,state) VALUES(?,?,?)').run(seq,agent,delivery);
    };
    const done=t=>({text:t,state:'done',evidence:'시험 통과'}),unv=t=>({text:t,state:'unverified',evidence:'확인 못 함'}),open=t=>({text:t,state:'open'});
    addUnit({seq:9001,text:'첫 줄 요청\n둘째 줄',age:2,items:[done('a'),done('b')],closed:true,closing:'끝냄'});
    addUnit({seq:9002,text:'일하는 중',age:1,items:[open('a')],delivery:'working'});
    addUnit({seq:9003,text:'줄 서 있음',age:1,items:[open('a')],delivery:'queued'});
    addUnit({seq:9004,text:'오래 멈춘 요청',age:30,items:[open('a'),unv('b')]});
    addUnit({seq:9005,text:'오래 멈춘 요청 둘',age:50,items:[done('a')]});
    addUnit({seq:9006,text:'미확인 남은 채 끝남',age:3,items:[unv('a')],closed:true,closing:'끝'});
    addUnit({seq:9007,text:'판정이 없었던 요청',age:40,items:[done('a')],closed:true,closing:'교차 검토 응답 없음',review:{state:'no_verdict',reviewerName:'검토자',round:1,report:'r',history:[]}});
    addUnit({seq:9008,text:'검토 중',age:1,items:[done('a')],review:{state:'pending',reviewerName:'검토자',round:1,report:'r',history:[]}});

    // 1) 상태·합계·필터
    const all=(await ctl({action:'status_board',room})).data;
    assert.equal(all.ok,true);
    const by=Object.fromEntries(all.rows.map(r=>[r.seq,r]));
    assert.equal(by[9001].title,'첫 줄 요청','요청 첫 줄만 보인다');
    assert.equal(by[9001].status,'done');assert.equal(by[9001].statusLabel,'끝남');
    assert.equal(by[9002].statusLabel,'진행 중');assert.equal(by[9003].statusLabel,'대기');
    assert.equal(by[9004].statusLabel,'멈춤');assert.equal(by[9004].stale,true,'30시간 움직임 없음 = 오래된 열린 작업');
    assert.equal(by[9004].checklist.unverified,1);assert.equal(by[9004].needsUser,true);
    assert.equal(by[9006].needsUser,true,'미확인이 남으면 사용자 확인 필요');
    assert.equal(by[9007].statusLabel,'판정 없음');assert.equal(by[9007].needsUser,true);
    assert.equal(by[9008].statusLabel,'검토 중');
    assert.equal(by[9001].commits[0]?.sha,commitSha,'요청 번호가 적힌 커밋이 붙는다');
    assert.equal(all.totals.unverified,2);
    assert(all.totals.running>=3&&all.totals.stale===2,JSON.stringify(all.totals));
    assert.equal(all.totals.installedVersion,fs.readFileSync(path.join(root,'VERSION'),'utf8').trim());
    assert(all.project===null||typeof all.project==='object','계획 현황은 없어도 표는 나온다');
    const only=async filter=>(await ctl({action:'status_board',room,filter})).data.rows.map(r=>r.seq).sort();
    assert.deepEqual(await only('done'),[9001,9006,9007].filter(s=>by[s].status==='done'));
    assert.deepEqual(await only('unverified'),[9004,9006]);
    assert(((await only('needsUser'))).includes(9007));
    assert(!(await only('running')).includes(9001));

    // 2) 휴대폰용 축소본: 줄 수 제한, 필요한 필드만
    const compact=(await ctl({action:'status_board',room,compact:true})).data;
    assert.equal(compact.rows.length,8);assert.equal(compact.rows[0].seq,9008);
    assert(!('closingReport' in compact.rows[0])&&!('commits' in compact.rows[0]),'축소본에는 긴 필드가 없다');
    assert.equal(compact.rows.find(r=>r.seq===9007).noVerdict,true);

    // 3) 원격(공유 안 된 방)은 403, 이 PC 화면은 200
    const DIRECT_KEY='k'.repeat(48);
    fs.writeFileSync(path.join(root,'local/remote-config.json'),JSON.stringify({site:'',deviceKey:'',siteAccess:'',enabled:false,remoteMode:'direct',directKey:DIRECT_KEY}));
    const login=await fetch(config.url+'/?key='+DIRECT_KEY,{redirect:'manual',headers:{'User-Agent':'Mozilla/5.0 (Linux; Android 14) Chrome/120.0 Mobile Safari/537.36'}});
    const devCookie='agent_room_direct='+/agent_room_direct=([^;]+)/.exec(login.headers.get('set-cookie')||'')[1];
    db.prepare('DELETE FROM remote_rooms WHERE room=?').run(room);
    for(const body of [{action:'status_board',room},{action:'cleanup_stale_units',room,picks:[{seq:9004,choice:'close'}]}]){
      const r=await ctl(body,devCookie);
      assert([401,403].includes(r.status),body.action+' from an unshared room must be refused, got '+r.status);
    }
    assert.equal(db.prepare('SELECT closed_at FROM work_units WHERE seq=9004').get().closed_at,null,'거절된 요청은 아무것도 닫지 못한다');
    db.prepare('INSERT OR IGNORE INTO remote_rooms(room,since) VALUES(?,0)').run(room);
    assert.equal((await ctl({action:'status_board',room,compact:true},devCookie)).status,200,'공유된 방은 기기에서도 볼 수 있다');

    // 4) 정리: 고른 것만 닫고, 종료 보고에 사용자가 정리함 + 시각, 미확인은 경고 목록에
    const res=(await ctl({action:'cleanup_stale_units',room,picks:[{seq:9004,choice:'close'},{seq:9005,choice:'keep'},{seq:9007,choice:'pass'},{seq:9002,choice:'close'},{seq:9999,choice:'close'},{seq:9003,choice:'bogus'}]})).data;
    assert.deepEqual(res.closed.sort(),[9002,9004,9007]);assert.deepEqual(res.kept,[9005]);
    assert.deepEqual(res.warned,[9004],'미확인이 남은 채 닫으면 경고로 알려 준다');
    assert(res.skipped.some(s=>s.seq===9999)&&res.skipped.some(s=>s.seq===9003));
    const u4=db.prepare('SELECT closing,closed_at FROM work_units WHERE seq=9004').get();
    assert(u4.closed_at&&/사용자가 정리함 · \d{4}-\d\d-\d\dT/.test(u4.closing),u4.closing);
    assert(/미확인 1건/.test(u4.closing),'미확인이 남은 채 닫았다는 것이 보고에 남는다');
    assert.equal(db.prepare('SELECT closed_at FROM work_units WHERE seq=9005').get().closed_at,null,'그대로 둠은 닫히지 않는다');
    assert.equal(JSON.parse(db.prepare('SELECT review FROM work_units WHERE seq=9007').get().review).state,'passed','판정 없음 → 통과로 처리');
    const after=(await ctl({action:'status_board',room})).data;
    assert.equal(after.rows.find(r=>r.seq===9004).statusLabel,'끝남');
    assert.equal(after.totals.stale,1,'남은 오래된 열린 작업은 그대로 하나');

    // PC 정리 창은 전체 현황 줄의 checklist.unverified(중첩 필드)를 읽어야 미확인 표시와 닫기 전 경고가 나온다(교차 검토 반려, 테라 6.1).
    assert(by[9004].checklist.unverified===1&&!('unverified' in by[9004]),'PC 줄의 미확인 수는 checklist.unverified에 있다');
    const uiSrc=fs.readFileSync(path.join(root,'index.html'),'utf8');
    const cleanup=uiSrc.slice(uiSrc.indexOf('function showStaleCleanup'),uiSrc.indexOf('function data24'));
    assert(cleanup.includes('r.checklist.unverified')&&!/[^.]r\.unverified\b/.test(cleanup),'showStaleCleanup reads r.checklist.unverified for the label and the warning');
    // 5) 에이전트용 project_status: 짧은 요약이 먼저, item으로 자세히, 계획 현황이 표에도 붙는다
    assert(fs.readFileSync(path.join(root,'bridge.cjs'),'utf8').includes("name:'project_status'"));
    assert(after.project?.summary?.plans>=1&&after.project.items.some(i=>i.id==='p1'),'표 위쪽에 계획 요약: '+JSON.stringify(after.project?.summary));
    const key=fs.readFileSync(path.join(root,'local/room-tool-key'),'utf8').trim();
    const turn=agent+'.'+require('node:crypto').createHmac('sha256',key).update(agent).digest('hex').slice(0,40);
    const tool=async args=>(await fetch(config.url+'/tool',{method:'POST',headers:{Authorization:'Bearer '+config.token,'Content-Type':'application/json'},body:JSON.stringify({action:'room_tool',turn,name:'project_status',args})})).json();
    const plan=after.project.items.find(i=>i.id==='p1');
    assert(plan&&plan.sources.requests.includes(9001)&&/현황판/.test(plan.title)&&plan.purpose,'PC 계획별 목록에 근거(요청·목적)가 실린다: '+JSON.stringify(plan));
    const phonePlan=(await ctl({action:'status_board',room,compact:true})).data.project.items.find(i=>i.id==='p1');
    assert(phonePlan&&phonePlan.sources.requests.includes(9001)&&!('purpose' in JSON.parse(JSON.stringify(phonePlan))&&phonePlan.purpose),'휴대폰 축소본에도 계획별 근거가 실린다(목적 원문은 뺌)');
    assert(!after.project.items.some(i=>String(i.id).startsWith('unit-')),'요청 줄(unit-…)은 계획 목록에 넣지 않는다');
    for(const f of ['index.html','remote-site/page.html'])assert(/function planListNode/.test(fs.readFileSync(path.join(root,f),'utf8'))&&/planRowText/.test(fs.readFileSync(path.join(root,f),'utf8')),f+' draws the plan list');
    const brief=await tool({});
    assert.equal(brief.ok,true,JSON.stringify(brief));assert(/전체 현황/.test(brief.text)&&/현황판 만들기/.test(brief.text),brief.text);
    assert(brief.summary.plans>=1);
    const detail=await tool({item:'p1'});
    assert.equal(detail.ok,true);assert.equal(detail.item?.id,'p1',JSON.stringify(detail).slice(0,300));
    const bad=await tool({filter:'zzz'});assert.equal(bad.ok,true,'알 수 없는 filter는 all로 본다');

    console.log('Passed: status board (states, totals, filters, commits, compact, remote 403, user-chosen cleanup, no_verdict pass, never automatic).');
  }finally{
    try{db?.close();}catch{}
    if(hub&&hub.exitCode===null){const closed=once(hub,'exit');hub.kill();await closed;}
    await sleep(400);
    try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

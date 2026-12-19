'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Cross review test (seq 7352): close_work on a coding unit with a big diff or an unverified item does not close at once;
// the hub sends the diff and evidence to an agent of another model family, closes on pass, sends notes back on reject
// (max 2 rounds), skips answers and small work, follows the app switch, and closes a unit whose reviewer ends without a verdict.
const assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-review-'));
for(const name of fs.readdirSync(__dirname))
  if((/\.(cjs|mjs|ps1)$/.test(name)||name==='index.html'||name==='VERSION')&&!/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
for(const dir of ['.codex','local','home','docs/architecture','proj'])fs.mkdirSync(path.join(root,dir),{recursive:true});
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath,claude:process.execPath}));
fs.writeFileSync(path.join(root,'local/settings.json'),JSON.stringify({agentHosts:false}));
const proj=path.join(root,'proj');
const git=(...args)=>execFileSync('git',args,{cwd:proj,windowsHide:true,stdio:'pipe'});
git('init','-q');git('config','user.email','t@example.com');git('config','user.name','t');git('config','core.autocrlf','false');
fs.writeFileSync(path.join(proj,'a.txt'),'start\n');git('add','.');git('commit','-qm','base','--date','2000-01-01T00:00:00');
execFileSync('git',['commit','--amend','-qm','base','--no-edit'],{cwd:proj,env:{...process.env,GIT_COMMITTER_DATE:'2000-01-01T00:00:00'},windowsHide:true,stdio:'pipe'});
const outer=path.join(root,'outer'), inner=path.join(outer,'inner');
fs.mkdirSync(path.join(outer,'docs/architecture'),{recursive:true});fs.mkdirSync(inner,{recursive:true});
for(const dir of [outer,inner]){
  const g=(...args)=>execFileSync('git',args,{cwd:dir,windowsHide:true,stdio:'pipe',env:{...process.env,GIT_COMMITTER_DATE:'2000-01-01T00:00:00',GIT_AUTHOR_DATE:'2000-01-01T00:00:00'}});
  g('init','-q');g('config','user.email','t@example.com');g('config','user.name','t');g('config','core.autocrlf','false');
  fs.writeFileSync(path.join(dir,'keep.txt'),'x\n');g('add','keep.txt');g('commit','-qm','base');
}
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
const {spawn}=require('node:child_process');
const fs=require('node:fs'),path=require('node:path');
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});
exports.discoverModels=async()=>[];
exports.cliCommand=()=>null;
function mcp(options,calls){
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[options.roomBridge,'room'],{env:{...process.env,AGENT_ROOM_TURN:options.roomToolToken},stdio:['pipe','pipe','inherit'],windowsHide:true});
    let buf='',id=0;const waiting=new Map(),out=[];
    child.stdout.on('data',c=>{buf+=c;for(let i=buf.indexOf('\\n');i>=0;i=buf.indexOf('\\n')){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;const m=JSON.parse(line);waiting.get(m.id)?.(m);}});
    const rpc=(method,params)=>new Promise(r=>{const n=++id;waiting.set(n,r);child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:n,method,params})+'\\n');});
    (async()=>{
      await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'mock',version:'1'}});
      const list=await rpc('tools/list',{});out.push(list.result.tools.map(t=>t.name).join(','));
      for(const [name,args] of calls){const r=await rpc('tools/call',{name,arguments:args});out.push(name+':'+(r.result.isError?'ERR ':'OK ')+r.result.content[0].text.slice(0,300));}
      child.stdin.end();resolve(out);
    })().catch(reject);
  });
}
const log=(project,entry)=>fs.appendFileSync(path.join(${JSON.stringify(root)},'turns.jsonl'),JSON.stringify(entry)+'\\n');
exports.runCodex=async(project,prompt,session,provider,model,effort,options={})=>{
  const p=String(prompt), cur=p.slice(p.lastIndexOf('Current request (seq'));
  let calls=[],reply=provider+' 턴 끝';
  if(provider==='codex'){
    if(/REVIEW-E/.test(cur)&&/회차/.test(cur))reply='확인했습니다.\\n[[REVIEW: pass / E 확인함]]';
    else if(/REVIEW-F/.test(cur)&&/1\\/2회차/.test(cur))reply='[[REVIEW: fail / F 경계값 처리 빠짐]]';
    else if(/REVIEW-F/.test(cur)&&/2\\/2회차/.test(cur))reply='[[REVIEW: pass / F 재확인함]]';
    else if(/REVIEW-G/.test(cur)&&/회차/.test(cur))reply='인용만 합니다:\\n'+'\u0060'.repeat(3)+'\\n[[REVIEW: pass / G 코드블록]]\\n'+'\u0060'.repeat(3);
    else if(/REVIEW-H/.test(cur)&&/회차/.test(cur))reply='판정 없이 끝냅니다';
    else if(/SLOW/.test(cur)){await new Promise(r=>setTimeout(r,6000));calls=[];}
    else if(/REVIEW-N/.test(cur)&&/회차/.test(cur))calls=[['review_verdict',{pass:true,notes:'N 확인'}]];
    else if(/REVIEW-Y/.test(cur)&&/회차/.test(cur))calls=[['review_verdict',{pass:true,notes:'Y 확인'}]];
    else if(/STALL|REVIEW-Y|NEWER/.test(cur))calls=[];
    else if(/2\\/2회차/.test(cur))calls=[['review_verdict',{pass:true,notes:'테스트 통과 확인'}]];
    else if(/1\\/2회차/.test(cur))calls=[['close_work',{report:'x'}],['review_verdict',{pass:false}],['review_verdict',{pass:false,notes:'경계값 처리 빠짐'}]];
  }else if(/교차 검토 반려/.test(cur))calls=[['close_work',{report:'경계값 고침'}]];
  else if(/REVIEW-[EFGH]/.test(cur)){
    const tag=cur.match(/REVIEW-([EFGH])/)[1];
    fs.writeFileSync(path.join(${JSON.stringify(proj)},'a.txt'),Array.from({length:40},(_,i)=>tag+' '+i).join('\\n')+'\\n');
    calls=[['checklist',{items:['코딩: '+tag+' 만들기']}],['check_item',{n:1,state:'done',evidence:'시험 통과'}],['close_work',{report:tag+' 완료'}]];
    if(tag==='H')reply='[[REVIEW: pass / 작성자가 스스로 통과시킴]]';
  }
  else if(/REVIEW-A/.test(cur)){
    fs.writeFileSync(path.join(${JSON.stringify(proj)},'a.txt'),Array.from({length:40},(_,i)=>'line '+i).join('\\n')+'\\n');
    calls=[['checklist',{items:['코딩: 기능 만들기']}],['check_item',{n:1,state:'done',evidence:'단위 시험 통과'}],['close_work',{report:'기능 완료'}]];
  }
  else if(/REVIEW-N/.test(cur)){
    fs.writeFileSync(path.join(${JSON.stringify(inner)},'b.txt'),Array.from({length:40},(_,i)=>'n '+i).join('\\n')+'\\n');
    calls=[['checklist',{items:['코딩: N 만들기']}],['check_item',{n:1,state:'done',evidence:'시험 통과'}],['close_work',{report:'N 완료'}]];
  }
  else if(/REVIEW-Y/.test(cur)){
    fs.writeFileSync(path.join(${JSON.stringify(proj)},'a.txt'),Array.from({length:40},(_,i)=>'y '+i).join('\\n')+'\\n');
    calls=[['checklist',{items:['코딩: Y 만들기']}],['check_item',{n:1,state:'done',evidence:'시험 통과'}],['close_work',{report:'Y 완료'}]];
  }
  else if(/REVIEW-B/.test(cur))calls=[['checklist',{items:['답변: 설명하기']}],['check_item',{n:1,state:'done',evidence:'답변함'}],['close_work',{report:'답변 완료'}]];
  else if(/REVIEW-C|STALL/.test(cur))calls=[['checklist',{items:['코딩: 작은 수정']}],['check_item',{n:1,state:'done',evidence:'확인 못 함'}],['close_work',{report:'작은 수정 완료'}]];
  const out=calls.length?await mcp(options,calls):[];
  log(project,{provider,cur:cur.slice(0,80),out});
  return {id:session||'t',reply};
};
`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:path.join(root,'home'),HOME:path.join(root,'home'),AGENT_ROOM_REVIEW_CHECK_MS:'500'};
delete env.OneDrive;delete env.OneDriveConsumer;delete env.OneDriveCommercial;
let hub,config,errors='';
async function until(check,label,ms=40000){const end=Date.now()+ms;while(Date.now()<end){const v=await check();if(v)return v;await sleep(250);}throw Error('Timed out: '+label+'\n'+errors.slice(-2000)+'\n'+(fs.existsSync(path.join(root,'turns.jsonl'))?fs.readFileSync(path.join(root,'turns.jsonl'),'utf8'):''));}
async function control(body){
  const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
  const r=await fetch(config.url+'/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:config.url,Cookie:cookie},body:JSON.stringify(body)});
  const data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data;
}
const state=async()=>(await fetch(config.url+'/state',{headers:{Authorization:'Bearer '+config.token}})).json();
const turns=()=>fs.existsSync(path.join(root,'turns.jsonl'))?fs.readFileSync(path.join(root,'turns.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(l=>JSON.parse(l)):[];
async function main(){
  hub=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
  hub.stderr.on('data',p=>errors+=p);
  config=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},'hub.json');
  const db=new DatabaseSync(path.join(root,'local/rooms.db'));db.exec('PRAGMA busy_timeout=5000');
  try{
    const before=new Set((await state()).rooms.map(r=>r.id));
    await control({action:'create',name:'review-test'});
    const room=(await state()).rooms.find(r=>!before.has(r.id)).id;
    const author=randomUUID(), reviewer=randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드','approved')").run(author,room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'claude','claude-opus-5-5',?,'dev')").run(author,proj,'t-'+author);
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'코덱스','approved')").run(reviewer,room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'codex','gpt-6.2-sol',?,'dev')").run(reviewer,root,'t-'+reviewer);
    const unitOf=text=>db.prepare("SELECT u.* FROM work_units u JOIN messages m ON m.seq=u.seq WHERE m.body LIKE ?").get('%'+text+'%');

    // A: big diff → review round 1 rejected → author fixes → round 2 passes → closed with the verdict in the report.
    await control({action:'user_message',room,text:'@클로드 REVIEW-A 기능 만들어 줘'});
    const a=await until(()=>{const u=unitOf('REVIEW-A');return u?.closed_at?u:null;},'unit A closed after review');
    const t=turns();
    const first=t.find(x=>x.provider==='claude'&&/REVIEW-A/.test(x.cur));
    assert.match(first.out[0],/review_verdict/,'tools/list has review_verdict');
    // close_work answers at once; the review gate runs in the background (#9244). The request row below proves the reviewer.
    assert.match(first.out.at(-1),/^close_work:OK .*"review":"checking"/,'big change is checked in the background: '+first.out.at(-1));
    const r1=t.find(x=>x.provider==='codex'&&x.out.length===4);
    assert.match(r1.out[1],/^close_work:ERR /,'reviewer turn cannot close the unit');
    assert.match(r1.out[2],/^review_verdict:ERR .*notes/,'reject needs notes');
    assert.match(r1.out[3],/^review_verdict:OK .*"rejected"/);
    const req1=db.prepare("SELECT body,recipient FROM messages WHERE request LIKE ?").get('unit-review:'+a.seq+':1');
    assert.equal(req1.recipient,reviewer);
    assert.match(req1.body,/변경이 큼/);assert.doesNotMatch(req1.body,/line 39/,'no diff text in the room');assert.match(req1.body,/git diff [0-9a-f]+/);assert.match(req1.body,/a\.txt/);assert.ok(req1.body.length<1200,'short request: '+req1.body.length);assert.match(req1.body,/단위 시험 통과/);
    const back=t.find(x=>x.provider==='claude'&&/교차 검토 반려/.test(x.cur));
    assert.match(back.out.at(-1),/^close_work:OK .*"checking"/);
    assert.match(a.closing,/경계값 고침[\s\S]*교차 검토 통과 \(코덱스\): 테스트 통과 확인/);
    const ra=JSON.parse(a.review);assert.equal(ra.state,'passed');assert.equal(ra.round,2);assert.equal(ra.history.length,2);

    // B: an answer unit closes at once.
    git('add','.');git('commit','-qm','after A');
    await control({action:'user_message',room,text:'@클로드 REVIEW-B 설명해 줘'});
    const b=await until(()=>{const u=unitOf('REVIEW-B');return u?.closed_at?u:null;},'unit B');
    assert.equal(b.review,null);assert.equal(b.closing,'답변 완료');

    // C: switch off → an unverified coding unit closes at once.
    await control({action:'set_app_setting',key:'crossReview',value:false});
    await control({action:'user_message',room,text:'@클로드 REVIEW-C 고쳐 줘'});
    const c=await until(()=>{const u=unitOf('REVIEW-C');return u?.closed_at?u:null;},'unit C');
    assert.equal(c.review,null);
    await control({action:'set_app_setting',key:'crossReview',value:true});

    // E~H: 도구가 없는 검토자(agy ACP)를 대신하는 [[REVIEW: pass|fail / 메모]] 대체 태그 (#141)
    const review=text=>JSON.parse(unitOf(text).review);
    git('add','.');git('commit','-q','--allow-empty','-m','before E');
    await control({action:'user_message',room,text:'@클로드 REVIEW-E 만들어 줘'});
    const e=await until(()=>{const u=unitOf('REVIEW-E');return u?.closed_at?u:null;},'unit E closed by tag verdict');
    assert.equal(JSON.parse(e.review).state,'passed','tag pass is recorded as passed');
    assert.match(e.closing,/교차 검토 통과 \(코덱스\): E 확인함/);
    assert(!db.prepare("SELECT body FROM messages WHERE relay_root IS NOT NULL OR 1=1").all().some(m=>/\[\[REVIEW:\s*pass \/ E 확인함\]\]/.test(m.body)),'tag line is stripped from the visible reply');
    git('add','.');git('commit','-q','--allow-empty','-m','after E');
    await control({action:'user_message',room,text:'@클로드 REVIEW-F 만들어 줘'});
    const f=await until(()=>{const u=unitOf('REVIEW-F');return u?.closed_at?u:null;},'unit F: tag reject then tag pass',60000);
    const rf=JSON.parse(f.review);assert.equal(rf.state,'passed');assert.equal(rf.round,2);assert.equal(rf.history[0].pass,false);assert.match(rf.history[0].notes||'',/F 경계값 처리 빠짐/);
    assert(turns().some(x=>x.provider==='claude'&&/교차 검토 반려/.test(x.cur)&&/REVIEW-F|F 경계값/.test(x.cur+JSON.stringify(x))||/교차 검토 반려/.test(x.cur)),'author gets the rejection');
    assert(db.prepare("SELECT 1 FROM messages WHERE body LIKE '%F 경계값 처리 빠짐%' AND recipient IS NOT NULL").get(),'fix notes delivered to the author');
    git('add','.');git('commit','-q','--allow-empty','-m','after F');
    await control({action:'user_message',room,text:'@클로드 REVIEW-G 만들어 줘'});
    const g=await until(()=>{const u=unitOf('REVIEW-G');return u?.closed_at?u:null;},'unit G: tag inside a code block is ignored',60000);
    assert.equal(JSON.parse(g.review).state,'no_verdict','a tag inside a code block is not a verdict');
    git('add','.');git('commit','-q','--allow-empty','-m','after G');
    await control({action:'user_message',room,text:'@클로드 REVIEW-H 만들어 줘'});
    const hUnit=await until(()=>{const u=unitOf('REVIEW-H');return u?.closed_at?u:null;},'unit H: author tag is ignored',60000);
    assert.notEqual(JSON.parse(hUnit.review).state,'passed','a tag from someone who is not the reviewer is ignored');
    git('add','.');git('commit','-q','--allow-empty','-m','after H');

    // D: reviewer ends its turn without a verdict → the unit closes with a warning.
    await control({action:'user_message',room,text:'@클로드 STALL 고쳐 줘'});
    const d=await until(()=>{const u=unitOf('STALL');return u?.closed_at?u:null;},'unit D');
    assert.equal(JSON.parse(d.review).state,'no_verdict');assert.match(d.closing,/교차 검토 응답 없음 \(코덱스: 판정 없이 턴이 끝남\)/);
    const card=(await state()).jobs.find(j=>j.id===d.seq);
    assert.ok(card.warnings.includes('교차 검토 응답 없음'),JSON.stringify(card.warnings));
    // E: (1) a verdict closes only the unit whose review request this turn answers, even when the same reviewer has
    // another review pending; (2) a review request queued while the reviewer is busy, with a newer chat message behind
    // it, still runs as its own turn instead of being merged or dropped to context.
    git('add','.');git('commit','-qm','after D','--allow-empty');
    const human=db.prepare("SELECT author FROM messages WHERE room=? AND author LIKE 'human:%' LIMIT 1").get(room).author;
    const now=new Date().toISOString();
    const xSeq=Number(db.prepare("INSERT INTO messages(room,author,request,body,created) VALUES(?,?,?,?,?)").run(room,human,'x-'+Date.now(),'FAKE-X 다른 작업',now).lastInsertRowid);
    const xMsg=Number(db.prepare("INSERT INTO messages(room,author,request,body,created,recipient) VALUES(?,?,?,?,?,?)").run(room,'system:review:'+room,'unit-review:'+xSeq+':1','[교차 검토 요청 · FAKE-X]',now,reviewer).lastInsertRowid);
    db.prepare("INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,'working',1)").run(xMsg,reviewer);
    db.prepare("INSERT INTO work_units(seq,room,kind,checklist,created,review) VALUES(?,?,'task','[]',?,?)").run(xSeq,room,now,JSON.stringify({state:'pending',round:1,reviewer,reviewerName:'코덱스',author,report:'X 보고',reasons:['big'],msg:xMsg,at:now,history:[]}));
    await control({action:'user_message',room,text:'@코덱스 SLOW 오래 걸리는 일'});
    await until(()=>turns().length&&fs.existsSync(path.join(root,'turns.jsonl'))&&db.prepare("SELECT 1 FROM deliveries d JOIN messages m ON m.seq=d.seq WHERE m.body LIKE '%SLOW%' AND d.member=? AND d.state IN ('submitting','working','accepted')").get(reviewer),'reviewer busy');
    await until(()=>turns().some(x=>x.provider==='claude'&&/SLOW/.test(x.cur)),'author skipped SLOW');
    await control({action:'user_message',room,text:'@클로드 REVIEW-Y 만들어 줘'});
    await until(()=>db.prepare("SELECT 1 FROM messages WHERE request LIKE 'unit-review:%' AND body LIKE '%REVIEW-Y%'").get(),'Y review queued');
    await until(()=>turns().some(x=>x.provider==='claude'&&/REVIEW-Y/.test(x.cur)),'author closed Y');
    await control({action:'pause_agent',room,participant:author,paused:true}); // NEWER goes to the busy reviewer only
    await control({action:'user_message',room,text:'@코덱스 NEWER 새 이야기'});
    const y=await until(()=>{const u=unitOf('REVIEW-Y');return u?.closed_at?u:null;},'unit Y closed',60000).catch(error=>{
      console.error(JSON.stringify(db.prepare('SELECT m.seq,m.request,substr(m.body,1,50) AS body,d.member,d.state FROM messages m LEFT JOIN deliveries d ON d.seq=m.seq WHERE m.seq>?').all(xMsg)));throw error;});
    await control({action:'pause_agent',room,participant:author,paused:false});
    assert.equal(JSON.parse(y.review).state,'passed','review ran as its own turn: '+y.closing);
    assert.match(y.closing,/교차 검토 통과 \(코덱스\): Y 확인/);
    const x=db.prepare('SELECT * FROM work_units WHERE seq=?').get(xSeq);
    assert.equal(JSON.parse(x.review).state,'pending','the other pending review is untouched');assert.equal(x.closed_at,null);
    // F: the project is a repo that also holds the real repo (E:\\agentroomfolder → agent-room-release): the review
    // request must point at the child repo where the change is, with that repo's base commit.
    db.prepare('UPDATE cli_sessions SET project=? WHERE member=?').run(outer,author);
    await control({action:'user_message',room,text:'@클로드 REVIEW-N 안쪽 저장소에서 만들어 줘'});
    const nUnit=await until(()=>{const u=unitOf('REVIEW-N');return u?.closed_at?u:null;},'unit N closed',60000);
    const nRow=db.prepare('SELECT body FROM messages WHERE request LIKE ?').get('unit-review:'+nUnit.seq+':1');if(!nRow)throw Error('no review for N: '+JSON.stringify(nUnit)+' '+JSON.stringify(turns().slice(-3)));const nReq=nRow.body;
    const innerBase=execFileSync('git',['rev-parse','HEAD'],{cwd:inner,encoding:'utf8',windowsHide:true}).trim().slice(0,10);
    assert.ok(nReq.includes('변경: '+inner+' · '),'points at the inner repo: '+nReq);
    assert.match(nReq,/b\.txt/);assert.ok(nReq.includes('git diff '+innerBase),'inner base commit');
    assert.ok(nReq.indexOf('변경: '+inner+' · ')<nReq.indexOf('변경: '+outer+' · ')||!nReq.includes('변경: '+outer+' · '),'the repo with the change comes first: '+nReq);
    assert.ok(!/inner\/ \(새 파일\)/.test(nReq),'a nested repo is not a new file of the outer one');
    assert.equal(JSON.parse(nUnit.review).state,'passed');
    console.log('Passed: cross review — big diff reviewed by another family (reject → fix → pass, 2 rounds), reviewer cannot close, answers skip, switch off skips, no verdict closes with a warning, verdict bound to its own request, review not merged behind newer chat, change found in a child repo.');
  }finally{
    try{db.close();}catch{}
    if(hub.exitCode===null){const c=once(hub,'exit');hub.kill();await c;}
    await sleep(500);try{removeTempRoot(root);}catch{}
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

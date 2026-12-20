'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Regression tests for flows that the main smoke test does not cover:
//  1. settings-assistant allow-list parity between hub.cjs and index.html
//  2. interrupted-update recovery (local/update-in-progress.json + backup restore) and its safety conditions
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');
const vm=require('node:vm');

// Desktop IPC uses the room timeline, including messages that have no delivery row for this agent.
{
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(':memory:');
  try{
    db.exec(`CREATE TABLE members(id TEXT, name TEXT);
      CREATE TABLE messages(seq INTEGER, room TEXT, author TEXT, recipient TEXT, retracted INTEGER, request TEXT, body TEXT);
      INSERT INTO members VALUES('peer','Peer'),('desktop','Desktop');`);
    const insert=db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)');
    for(let seq=1;seq<=14;seq++)insert.run(seq,'room','peer',null,0,'msg:'+seq,'message '+seq);
    insert.run(15,'room','peer','other',0,'dm:15','private to someone else');
    insert.run(16,'room','peer','desktop',0,'dm:16','private to this desktop');
    insert.run(17,'other-room','peer',null,0,'msg:17','different room');
    insert.run(18,'room','peer',null,0,'interim:18','interim');
    insert.run(19,'room','peer',null,1,'msg:19','retracted');
    insert.run(20,'room','peer',null,0,'msg:20','current request');
    insert.run(21,'room','peer',null,0,'msg:21','later message');
    const hub=fs.readFileSync(path.join(__dirname,'hub.cjs'),'utf8');
    const start=hub.indexOf('function desktopRecentContext(');
    const end=hub.indexOf('async function cliTurn(',start);
    assert(start>=0&&end>start);
    const context=new Function('all',hub.slice(start,end)+'\nreturn desktopRecentContext;')((sql,...args)=>db.prepare(sql).all(...args));
    assert.deepEqual(context('room','desktop',20).map(m=>m.seq),[6,7,8,9,10,11,12,13,14,16]);
    const direct=hub.slice(hub.indexOf("if(error.cliCode==='active_writer'&&session.provider==='codex'"));
    assert.match(direct,/desktopRecentContext\(row\.room,participant,inputSeq\)/);
    assert.match(direct,/for\(const \{seq\} of desktopContext\)run\(/);
  }finally{db.close();}
}

// ---- 1. allow-list parity -------------------------------------------------------------------------------
{
  const hub=fs.readFileSync(path.join(__dirname,'hub.cjs'),'utf8');
  const page=fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
  const block=hub.match(/const ASSISTANT_ACTIONS=\{([\s\S]*?)\n\};/);
  assert.ok(block,'ASSISTANT_ACTIONS block not found in hub.cjs');
  const serverActions=new Set([...block[1].matchAll(/^\s{2}([a-z_]+):'/gm)].map(m=>m[1]));
  serverActions.add('report_issue'); // proposed through its own branch, not the table
  const clientBlock=page.match(/function splitAssistantActions[\s\S]*?new Set\(\[([^\]]*)\]\)/);
  assert.ok(clientBlock,'allowed set not found in splitAssistantActions');
  const clientActions=new Set([...clientBlock[1].matchAll(/'([a-z_]+)'/g)].map(m=>m[1]));
  assert.ok(serverActions.size>=10,'unexpectedly small server action list');
  assert.deepEqual([...serverActions].sort(),[...clientActions].sort(),
    'ASSISTANT_ACTIONS (hub.cjs) and splitAssistantActions (index.html) must list the same actions');

  const presetsStart=page.indexOf('  card.append(more);')+'  card.append(more);'.length;
  const presetsCode=page.slice(presetsStart,page.indexOf('  nodes.push(card);',presetsStart));
  const renderPresets=hasRoom=>{
    const buttons=[], requests=[];
    vm.runInNewContext(presetsCode,{hasRoom,document:{createElement:()=>({append:(...items)=>buttons.push(...items)})},
      el:()=>({}),card:{append(){}},control:request=>requests.push(request.name)});
    for(const button of buttons)button.onclick();
    return requests;
  };
  assert.deepEqual(renderPresets(true),[],'Opening a named empty room must not offer buttons that create another room');
  assert.deepEqual(renderPresets(false),['가벼운 질문','코딩 작업','AI 회의']);
}

// ---- 1b. CLI version recording (record only; flag only on known mismatch symptoms) ----------------------
{
  const cv=require('./cli-versions.cjs');
  assert.equal(cv.parseVersion('codex-cli 0.48.2'),'0.48.2');
  assert.equal(cv.parseVersion('2.1.4 (Claude Code)'),'2.1.4');
  assert.equal(cv.parseVersion('no version here'),null);
  assert.ok(cv.looksLikeVersionMismatch("error: unexpected argument '--sandbox' found"));
  assert.ok(!cv.looksLikeVersionMismatch('usage limit reached'));
  let calls=0;
  const run=(file,args,opts,cb)=>{calls++;cb(file.includes('bad')?Error('x'):null,'tool 1.2.3\n','');};
  cv.clearCache();
  cv.readVersions({codex:'C:/a/codex.exe',claude:'C:/bad/claude.exe',agy:''},{run}).then(async v=>{
    assert.deepEqual(v,{codex:'1.2.3',claude:null,agy:null});
    await cv.readVersion('C:/a/codex.exe',{run});
    assert.equal(calls,2,'version lookups must be cached');
  }).catch(e=>{console.error(e);process.exitCode=1;});
}

// ---- 2. interrupted-update recovery ---------------------------------------------------------------------
const procs=[];
const cleanup=[];
function makeRoot(prefix='agent-room-flow-'){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),prefix));
  cleanup.push(root);
  for(const name of ['hub.cjs','remote-request-security.cjs','shared-sync.cjs','shared-route.cjs', 'shared-cutover.cjs','shared-direct.cjs','shared-tls.cjs','shared-tunnel.cjs','shared-cloudflared.cjs','shared-consensus.cjs','shared-replication.cjs','shared-permissions.cjs','db.cjs','limits.cjs','usage-budget.cjs','verify-cache.cjs','wake-agent.cjs','handoff-packet.cjs','addressing.cjs','context-clip.cjs','supervise-mode.cjs','meeting-scope.cjs','git-guard.cjs','updater.cjs','bridge.cjs','handoff.cjs','work-insights.cjs','status-board.cjs','project-ledger.cjs','managed-codex.cjs','codex-app-server.cjs','codex-ipc.cjs','cli-versions.cjs','index.html','VERSION']){
    const from=path.join(__dirname,name);
    if(fs.existsSync(from))fs.copyFileSync(from,path.join(root,name));
  }
  fs.mkdirSync(path.join(root,'.codex'));
  fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
  fs.mkdirSync(path.join(root,'local'),{recursive:true});
  return root;
}
function startHub(root,extraEnv={}){
  const child=spawn(process.execPath,[...(extraEnv.SHARED_TEST_RELAY?['--require',path.join(root,'shared-test-preload.cjs')]:[]),path.join(root,'hub.cjs')],{
    env:{...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,...extraEnv},stdio:['ignore','pipe','pipe'],windowsHide:true
  });
  procs.push(child);
  return child;
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=20000,label='condition'){
  const end=Date.now()+ms;
  while(Date.now()<end){const v=await fn();if(v)return v;await sleep(100);}
  throw Error('Timed out waiting for '+label);
}
function writeMarker(root,{backup,files,updaterPid}){
  // Write with UTF-8 BOM to match Windows PowerShell 5.1 Set-Content -Encoding utf8 output.
  fs.writeFileSync(path.join(root,'local/update-in-progress.json'),'\uFEFF'+JSON.stringify({backup,files,updaterPid,from:'1.0.0',to:'9.9.9'}));
}
const markerPath=root=>path.join(root,'local/update-in-progress.json');
async function waitHubJson(root){
  return until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local/hub.json'),'utf8'));}catch{return null;}},20000,'hub.json');
}
async function stopHub(cfg){
  try{await fetch(cfg.url+'/shutdown_for_update',{method:'POST',headers:{Authorization:'Bearer '+cfg.token,'Content-Type':'application/json'},body:'{}'});}catch{}
}

async function restoresFromBackup(){
  const root=makeRoot();
  const backup=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-update-flowtest-'));
  cleanup.push(backup);
  fs.writeFileSync(path.join(backup,'VERSION'),'0.0.1-restored');
  fs.mkdirSync(path.join(backup,'sub'));
  fs.writeFileSync(path.join(backup,'sub','nested.txt'),'nested-restored');
  // Escape attempts must be skipped, not followed.
  writeMarker(root,{backup,files:['VERSION','sub/nested.txt','../escaped.txt'],updaterPid:99999999});
  const hub=startHub(root);
  // The first hub restores the files, respawns itself on the restored code and exits.
  const [code]=await once(hub,'exit');
  assert.equal(code,0,'recovering hub should exit cleanly after respawn');
  assert.equal(fs.readFileSync(path.join(root,'VERSION'),'utf8'),'0.0.1-restored');
  assert.equal(fs.readFileSync(path.join(root,'sub','nested.txt'),'utf8'),'nested-restored');
  assert.equal(fs.existsSync(path.join(path.dirname(root),'escaped.txt')),false,'path escape must not be restored');
  assert.equal(fs.existsSync(markerPath(root)),false,'marker must be removed after recovery');
  // The respawned hub must start (with recovery disabled so it does not loop) and be stoppable.
  const cfg=await waitHubJson(root);
  assert.match(cfg.url,/^http:\/\/127\.0\.0\.1:\d+$/);
  await stopHub(cfg);
}

async function ignoresUnsafeBackup(){
  const root=makeRoot();
  const outside=fs.mkdtempSync(path.join(os.tmpdir(),'not-an-update-backup-'));
  cleanup.push(outside);
  fs.writeFileSync(path.join(outside,'VERSION'),'must-not-be-copied');
  const before=fs.readFileSync(path.join(root,'VERSION'),'utf8');
  writeMarker(root,{backup:outside,files:['VERSION'],updaterPid:99999999});
  const hub=startHub(root);
  const [line]=await Promise.race([once(hub.stdout,'data'),once(hub,'exit').then(([c])=>{throw Error('hub exited early: '+c);})]);
  assert.match(String(line),/^http:\/\/127\.0\.0\.1:\d+/);
  assert.equal(fs.readFileSync(path.join(root,'VERSION'),'utf8'),before,'backup outside the temp update folder must be ignored');
  assert.equal(fs.existsSync(markerPath(root)),false,'unusable marker must be cleaned up');
  hub.kill();
}

async function leavesRunningUpdaterAlone(){
  const root=makeRoot();
  const backup=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-update-flowtest-'));
  cleanup.push(backup);
  fs.writeFileSync(path.join(backup,'VERSION'),'must-not-be-restored-yet');
  const before=fs.readFileSync(path.join(root,'VERSION'),'utf8');
  // This test process stands in for a live updater.
  writeMarker(root,{backup,files:['VERSION'],updaterPid:process.pid});
  const hub=startHub(root);
  const [line]=await Promise.race([once(hub.stdout,'data'),once(hub,'exit').then(([c])=>{throw Error('hub exited early: '+c);})]);
  assert.match(String(line),/^http:\/\/127\.0\.0\.1:\d+/);
  assert.equal(fs.readFileSync(path.join(root,'VERSION'),'utf8'),before,'must not restore while the updater is still alive');
  assert.equal(fs.existsSync(markerPath(root)),true,'marker must stay while the updater is alive');
  hub.kill();
}

// The relay sends the hub token to the address in local/hub.json: any loopback port is fine (the hub may move
// off 4317), but a non-loopback host must be refused before any request is made.
async function relayHubAddressRules(){
  const http=require('node:http');
  const seen=[];
  const fake=http.createServer((req,res)=>{seen.push({url:req.url,auth:req.headers.authorization||''});res.writeHead(200,{'Content-Type':'application/json'}).end('{}');});
  await new Promise(r=>fake.listen(0,'127.0.0.1',r));
  const port=fake.address().port;
  const runRelay=async hubUrl=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-relay-'));
    cleanup.push(root);
    fs.copyFileSync(path.join(__dirname,'remote-sync.cjs'),path.join(root,'remote-sync.cjs'));
    fs.mkdirSync(path.join(root,'local'));
    fs.writeFileSync(path.join(root,'local','hub.json'),JSON.stringify({url:hubUrl,token:'relay-test-token'}));
    const child=spawn(process.execPath,[path.join(root,'remote-sync.cjs'),'https://relay-test.invalid'],{
      env:{...process.env,AGENT_ROOM_DEVICE_KEY:'k'.repeat(40)},stdio:['ignore','pipe','pipe'],windowsHide:true
    });
    procs.push(child);
    let stderr='';
    child.stderr.on('data',d=>{stderr+=String(d);});
    return {child,stderr:()=>stderr};
  };
  try{
    const ok=await runRelay('http://127.0.0.1:'+port);
    await until(()=>seen.length>0,15000,'relay to call the fake hub on a non-default port');
    assert.equal(seen[0].url,'/state?share=1&limit=1000');
    assert.equal(seen[0].auth,'Bearer relay-test-token');
    ok.child.kill();
    seen.length=0;
    const bad=await runRelay('http://localhost:'+port);
    await until(()=>/Unexpected local hub address/.test(bad.stderr()),15000,'relay to refuse a non-127.0.0.1 hub address');
    await sleep(500);
    assert.equal(seen.length,0,'relay must not contact a non-loopback hub address');
    bad.child.kill();
  }finally{fake.close();}
}

// Port conflicts: another program on the default port -> the hub moves to a free port and publishes it in hub.json;
// another Agent Room hub on the default port -> no second hub is started.
async function portConflictRules(){
  const http=require('node:http');
  const net=require('node:net');
  const freePort=()=>new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
  const spawnDefaultPort=(root,port)=>{
    const env={...process.env,AGENT_ROOM_PROJECT:root,AGENT_ROOM_DEFAULT_PORT:String(port),AGENT_ROOM_NO_BACKGROUND:'1'};
    delete env.ROOM_PORT;
    const child=spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','pipe','pipe'],windowsHide:true});
    procs.push(child);
    return child;
  };
  // A: a foreign program holds the default port.
  const port=await freePort();
  const foreign=http.createServer((req,res)=>res.writeHead(200).end('not agent room'));
  await new Promise(r=>foreign.listen(port,'127.0.0.1',r));
  try{
    const rootA=makeRoot();
    const hubA=spawnDefaultPort(rootA,port);
    const cfg=await waitHubJson(rootA);
    const movedPort=Number(new URL(cfg.url).port);
    assert.notEqual(movedPort,port,'hub must not claim the occupied port');
    const state=await (await fetch(cfg.url+'/state')).json();
    assert.ok(state.version,'hub on the fallback port must answer');
    // B: an Agent Room hub already holds a port -> a second hub on the same default exits without publishing an address.
    const rootB=makeRoot();
    const hubB=spawnDefaultPort(rootB,movedPort);
    const [code]=await once(hubB,'exit');
    assert.equal(code,0,'second hub should exit quietly when an Agent Room hub already owns the port');
    assert.equal(fs.existsSync(path.join(rootB,'local/hub.json')),false,'second hub must not publish an address');
    const [fallbackDuplicate]=await once(spawnDefaultPort(makeRoot(),port),'exit');
    assert.equal(fallbackDuplicate,0,'a hub on an occupied fallback port also prevents duplicate startup');
    await new Promise(resolve=>foreign.close(resolve));
    const [sameInstallDuplicate]=await once(spawnDefaultPort(rootA,port),'exit');
    assert.equal(sameInstallDuplicate,0,'the same installation must reuse its running hub after the default port is freed');
    assert.equal((await waitHubJson(rootA)).url,cfg.url);
    await stopHub(cfg);
    await once(hubA,'exit');
  }finally{foreign.close();}
  // C: an explicit ROOM_PORT is never moved.
  const taken=await freePort();
  const holder=http.createServer((req,res)=>res.end('x'));
  await new Promise(r=>holder.listen(taken,'127.0.0.1',r));
  try{
    const rootC=makeRoot();
    const hubC=spawn(process.execPath,[path.join(rootC,'hub.cjs')],{env:{...process.env,AGENT_ROOM_PROJECT:rootC,ROOM_PORT:String(taken)},stdio:'ignore',windowsHide:true});
    procs.push(hubC);
    const [code]=await once(hubC,'exit');
    assert.equal(code,1,'explicit ROOM_PORT that is taken must fail instead of moving');
  }finally{holder.close();}
}

// Many Windows users have Korean user names and folders with spaces. The hub must start from such a path,
// answer requests, and keep its data inside it.
async function startsFromKoreanSpacedPath(){
  const root=makeRoot('OneDrive - 에이전트 룸 테스트 폴더 ');
  assert.match(root,/에이전트 룸 테스트 폴더 /);
  const hub=startHub(root);
  const [line]=await Promise.race([once(hub.stdout,'data'),once(hub,'exit').then(([c])=>{throw Error('hub exited early from Korean/space path: '+c);})]);
  const url=String(line).trim();
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
  const state=await (await fetch(url+'/state')).json();
  assert.ok(state.version,'hub must answer from a Korean/space path');
  assert.ok(fs.existsSync(path.join(root,'local','rooms.db')),'database must be created inside the install folder');
  hub.kill();
}

// Rooms without their own folder get <workspaces>/<date>_<name>; "reset" returns to it after a custom folder.
async function defaultRoomFolders(){
  const root=makeRoot();
  const ws=path.join(root,'workspaces');
  fs.writeFileSync(path.join(root,'managed-codex.cjs'),`exports.runCodex=async(project,prompt)=>{
    const context=prompt.includes('Workspace context: '+JSON.stringify(project)+' is the default workspace Agent Room created for this room.');
    return {id:'workspace-mock',reply:(context?'With':'Without')+' workspace context'};
  };`);
  const hub=startHub(root,{AGENT_ROOM_PROJECT:'',AGENT_ROOM_WORKSPACES:ws});
  const cfg=await waitHubJson(root);
  const tool=async body=>{
    const cookie='agent_room='+fs.readFileSync(path.join(root,'local/browser-key'),'utf8').trim();
    const r=await fetch(cfg.url+'/control',{method:'POST',headers:{Origin:cfg.url,Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify(body)});
    const j=await r.json();if(!r.ok)throw Error('tool '+body.action+' '+r.status+' '+JSON.stringify(j));return j;
  };
  const created=await tool({action:'create',name:'테스트: 방/1'});
  const room=created.createdRoom||created.rooms?.find(r=>r.name==='테스트: 방/1')?.id;
  assert.ok(room,'room id');
  const diag=await tool({action:'diagnose'});
  const projCheck=diag.diagnosis.items.find(i=>i.id==='project');
  assert.equal(projCheck?.ok,true,'unset global project should pass diagnose via auto-created workspaces');
  assert.match(projCheck?.detail||'',/방마다 자동 생성/);
  const custom=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-custom-'));cleanup.push(custom);
  await tool({action:'set_project',room,roomOnly:true,project:custom});
  let st=await (await fetch(cfg.url+'/state',{headers:{Authorization:'Bearer '+cfg.token}})).json();
  assert.equal(path.resolve(st.rooms.find(r=>r.id===room).project),path.resolve(custom));
  await tool({action:'set_project',room,roomOnly:true,reset:true,project:''});
  st=await (await fetch(cfg.url+'/state',{headers:{Authorization:'Bearer '+cfg.token}})).json();
  const dir=st.rooms.find(r=>r.id===room).project;
  assert.equal(path.dirname(dir),ws,'default folder lives under workspaces');
  assert.match(path.basename(dir),/^\d{4}-\d{2}-\d{2}_테스트 방1$/);
  assert.ok(fs.statSync(dir).isDirectory());
  await tool({action:'set_room_arch_docs',room,value:false});
  st=await (await fetch(cfg.url+'/state',{headers:{Authorization:'Bearer '+cfg.token}})).json();
  assert.equal(st.rooms.find(r=>r.id===room).arch_docs,0);
  const sendAndRead=async(room,text,expected,count)=>{
    const res=await tool({action:'quick_start',room,text,provider:'codex'});
    assert.equal(res.createdRoom,room);
    const readState=()=>fetch(cfg.url+'/state?room='+encodeURIComponent(room),{headers:{Authorization:'Bearer '+cfg.token}}).then(r=>r.json());
    await until(async()=> (await readState()).messages.filter(m=>m.body===expected).length===count,20000,expected);
  };
  await sendAndRead(room,'First workspace request','With workspace context',1);
  await sendAndRead(room,'Follow-up workspace request','Without workspace context',1);
  const existing=(await tool({action:'create',name:'Existing project'})).createdRoom;
  await tool({action:'set_project',room:existing,roomOnly:true,project:custom});
  await sendAndRead(existing,'First request in an existing project','Without workspace context',1);
  hub.kill();
}

// Subagent replies wake the parent by default; a line with only [[NOT_CALL_PARENT]] (outside code fences) opts out.
function subagentParentCallRules(){
  const src=fs.readFileSync(path.join(__dirname,'hub.cjs'),'utf8');
  const start=src.indexOf('function stripParentTags');
  assert.ok(start>=0,'stripParentTags missing from hub.cjs');
  const end=src.indexOf('\nconst leadingEndTag',start);
  const strip=new Function(src.slice(start,end)+'\nreturn stripParentTags;')();
  assert.deepEqual(strip('[[NOT_CALL_PARENT]]\nnote for the room'),{text:'note for the room',notCall:true});
  assert.deepEqual(strip('progress\n  [[not_call_parent]]  \n'),{text:'progress\n',notCall:true});
  assert.equal(strip('plain reply').notCall,false,'no tag means the parent is woken');
  assert.equal(strip('mention [[NOT_CALL_PARENT]] mid-sentence').notCall,false,'a mid-sentence mention does not opt out');
  assert.equal(strip('```\n[[NOT_CALL_PARENT]]\n```').notCall,false,'a tag inside a code fence does not opt out');
  // The older mark must not leak into the room and must not change anything.
  assert.deepEqual(strip('[[CALL_PARENT]]\nresult'),{text:'result',notCall:false});
  // The wake-up depends only on the opt-out.
  assert.match(src,/const reportsToParent=Boolean\(row\.parent\)&&!notCallParent&&!questionResult\.asked;/,'default wake-up unless opted out or awaiting user input');
  const gates=(src.match(/reportsToParent/g)||[]).length;
  assert.ok(gates>=4,'parent wake-ups must all depend on reportsToParent (found '+gates+' references)');
  // Standalone [[AGENT_ROOM_NO_REPLY]] lines mixed with real content must be stripped (while code fences stay intact),
  // and mirror deduplication must still recognize the reply when tags/NO_REPLY differ (seq 6444/6445).
  const splitStart=src.indexOf('function splitAgentTagLines');
  const splitEnd=src.indexOf('\nfunction ',splitStart+10);
  const mirrorStart=src.indexOf('const stripNoReplyLines=');
  const mirrorEnd=src.indexOf('\nfunction rememberManagedReply',mirrorStart);
  assert.ok(splitStart>=0&&mirrorStart>=0&&mirrorEnd>mirrorStart,'stripNoReplyLines/matchesMirroredText missing');
  const {stripNoReplyLines:stripNoReply,matchesMirroredText:matchMirror}=new Function(
    src.slice(splitStart,splitEnd)+'\n'+src.slice(start,end)+'\n'+src.slice(mirrorStart,mirrorEnd)+'\nreturn {stripNoReplyLines,matchesMirroredText};'
  )();
  assert.equal(stripNoReply('[[AGENT_ROOM_NO_REPLY]]\n[[AGENT_ROOM_NO_REPLY]]\n\n실제 답변입니다.'),'실제 답변입니다.');
  assert.equal(stripNoReply('[[AGENT_ROOM_NO_REPLY]]\n  [[AGENT_ROOM_NO_REPLY]]  '),'');
  assert.equal(stripNoReply('```\n[[AGENT_ROOM_NO_REPLY]]\n```'),'```\n[[AGENT_ROOM_NO_REPLY]]\n```');
  const rec='[[AGENT_ROOM_NO_REPLY]]\n[[AGENT_ROOM_NO_REPLY]]\n\nAR-Win11 창을 바탕화면에 띄우고 로그인 화면을 열어 두었습니다.';
  const mir='AR-Win11 창을 바탕화면에 띄우고 로그인 화면을 열어 두었습니다.\n\n[[ASK_USER: {"question":"완료하셨나요?","options":["완료"]}]]\n[[NOT_CALL_PARENT]]';
  assert.equal(matchMirror(mir,rec),true,'mirror must deduplicate even when recorded had NO_REPLY prefix and stripped tags');
  assert.equal(matchMirror('완전히 다른 새로운 보고입니다. 충분히 긴 문장입니다.',rec),false);
}

function remoteShareDefaults(){
  const {initDb}=require('./db.cjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-share-'));
  cleanup.push(dir);
  // 새 설치: 모든 방 공유가 기본이고, 새로 만든 방은 자동으로 원격 목록에 들어간다.
  let d=initDb(dir);
  assert.equal(d.one('SELECT share_all FROM remote_options').share_all,1);
  d.run("INSERT INTO rooms(id,name) VALUES('fresh-a','a')");
  assert.ok(d.one("SELECT room FROM remote_rooms WHERE room='fresh-a'"),'new room should be shared automatically');
  // 예전 설치: 공유에서 빠져 있던 방은 제외 목록으로 보존하고, 설정 도우미 방은 공유한다.
  d.run("INSERT INTO rooms(id,name) VALUES('old-shared','s'),('old-hidden','h')");
  d.run("INSERT INTO rooms(id,name,memo) VALUES('old-helper','helper','[설정 도우미 방]')");
  d.run("DELETE FROM remote_rooms WHERE room IN ('old-hidden','old-helper')");
  d.run('DROP TABLE remote_excluded');
  d.run('UPDATE remote_options SET share_all=0');
  d.db.close();
  d=initDb(dir);
  assert.equal(d.one('SELECT share_all FROM remote_options').share_all,1);
  assert.ok(d.one("SELECT room FROM remote_excluded WHERE room='old-hidden'"),'previously hidden room should be kept excluded');
  assert.ok(!d.one("SELECT room FROM remote_rooms WHERE room='old-hidden'"),'excluded room must stay private');
  assert.ok(d.one("SELECT room FROM remote_rooms WHERE room='old-helper'"),'assistant room should be shared');
  assert.ok(!d.one("SELECT room FROM remote_excluded WHERE room='old-helper'"));
  assert.ok(d.one("SELECT room FROM remote_rooms WHERE room='old-shared'"));
  d.run("INSERT INTO rooms(id,name) VALUES('later','l')");
  assert.ok(d.one("SELECT room FROM remote_rooms WHERE room='later'"),'room created after migration is shared');
  // 한 번만 옮긴다: 다시 열어도 제외 목록과 공유 상태가 그대로다.
  d.db.close();
  d=initDb(dir);
  assert.ok(d.one("SELECT room FROM remote_excluded WHERE room='old-hidden'"));
  assert.ok(!d.one("SELECT room FROM remote_rooms WHERE room='old-hidden'"));
  d.db.close();
}
function handoffIndependentAgentsAndRestart(){
  const {initDb}=require('./db.cjs');
  const {createHandoff}=require('./handoff.cjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-handoff-flow-'));
  cleanup.push(root);
  const room='handoff-flow-room';
  const ids=new Set(['worker','helper','reviewer']);
  const acceptedRuns=[];
  const makeApi=d=>createHandoff({
    db:d.db,all:d.all,one:d.one,run:d.run,
    member:(id,requestedRoom)=>{
      if(requestedRoom!==room||!ids.has(id))throw Error('Unknown participant.');
      return {id,room,state:'approved'};
    },
    notify:()=>{},
    startAccepted:(task,memberId)=>{
      acceptedRuns.push({taskId:task.id,memberId});
      return 7000+acceptedRuns.length;
    },
    isLocalNode:id=>id==='worker-pc',
    nodesForRoom:()=>[{node_id:'worker-pc'}]
  });
  let d=initDb(root);
  d.run('INSERT INTO rooms(id,name) VALUES(?,?)',room,'handoff test');
  for(const [id,name] of [['worker','Worker'],['helper','Helper'],['reviewer','Reviewer']])
    d.run("INSERT INTO members(id,room,name,state) VALUES(?,?,?,'approved')",id,room,name);
  for(const id of ids){
    assert.equal(d.one('SELECT parent FROM members WHERE id=?',id).parent,null,id+' must be independent (no parent agent)');
  }
  let api=makeApi(d);
  const created=api.change({
    action:'handoff_create',title:'Delegated regression check',summary:'Parent delegated a bounded piece.',
    next:'Implement and report the focused result.',doneWhen:'Reviewer confirms the report.',files:'feature.cjs',
    target:'worker',verifier:'reviewer',ownerNode:'worker-pc'
  },'human:'+room,room);
  assert.equal(created.task.owner,'worker');
  assert.equal(created.task.verifier,'reviewer');
  const scheduled=api.change({action:'handoff_schedule',id:created.task.id,revision:created.task.revision},'human:'+room,room);
  assert.match(scheduled.task.mesh_run,/^[0-9a-f-]{36}$/,'scheduled run has a stable idempotency key');
  const offered=api.change({action:'handoff_offer',id:created.task.id,revision:scheduled.task.revision,target:'helper',next:'Continue the delegated implementation.',ownerNode:'worker-pc'},'worker',room);
  assert.equal(offered.task.status,'offered');
  const accepted=api.change({action:'handoff_accept',id:created.task.id,revision:offered.task.revision},'helper',room);
  assert.equal(accepted.task.owner,'helper');
  assert.equal(accepted.task.owner_node,'worker-pc');
  assert.equal(acceptedRuns.length,1,'accepting a full handoff between independent agents on the same PC registers one execution');
  assert.deepEqual(acceptedRuns[0],{taskId:created.task.id,memberId:'helper'});
  assert.equal(accepted.task.execution_member,'helper');
  assert.equal(accepted.task.execution_seq,7001);
  assert.throws(()=>api.change({action:'handoff_accept',id:created.task.id,revision:accepted.task.revision},'helper',room),/receiving participant/i,'a full handoff cannot be accepted twice');
  assert.equal(acceptedRuns.length,1,'a repeated full-handoff acceptance must not register another execution');
  const reported=api.change({action:'handoff_complete',id:created.task.id,revision:accepted.task.revision,note:'Implementation report is ready.'},'helper',room);
  assert.equal(reported.task.status,'verifying','worker report must await the assigned reviewer');
  assert.throws(()=>api.change({action:'handoff_complete',id:created.task.id,revision:reported.task.revision},'worker',room),/assigned verifier/i);
  const verified=api.change({action:'handoff_complete',id:created.task.id,revision:reported.task.revision,note:'Reviewed.'},'reviewer',room);
  assert.equal(verified.task.status,'done');
  const stableUid=verified.task.mesh_uid;
  const queued=api.change({
    action:'handoff_create',title:'Restarted scheduled task',summary:'Keep the accepted run durable.',
    next:'Run once after restart.',doneWhen:'One execution record exists.',files:'runner.cjs',
    target:'worker',ownerNode:'worker-pc'
  },'human:'+room,room);
  const queuedSchedule=api.change({action:'handoff_schedule',id:queued.task.id,revision:queued.task.revision},'human:'+room,room);
  const stableRun=queuedSchedule.task.mesh_run;
  assert.ok(stableRun,'scheduled task has a durable run id');

  const parent=api.change({
    action:'handoff_create',title:'Parent task remains with reviewer',summary:'The original owner delegates a bounded part.',
    next:'Integrate and review the subtask.',doneWhen:'Parent owner confirms integration.',files:'integration.cjs',
    target:'reviewer',ownerNode:'worker-pc'
  },'human:'+room,room);
  const parentOwner=parent.task.owner;
  const splitInput={
    action:'handoff_split',id:parent.task.id,revision:parent.task.revision,target:'helper',
    title:'Child implementation',summary:'Only the listed file is in scope.',next:'Implement child behavior.',
    files:'child-feature.cjs',doneWhen:'Child behavior and focused regression pass.'
  };
  const split=api.change(splitInput,'reviewer',room);
  assert.equal(split.task.parent_task,parent.task.id);
  assert.equal(split.task.owner,parentOwner,'split proposal keeps the parent owner until accepted');
  assert.equal(split.task.verifier,parentOwner,'original parent owner is assigned as verifier');
  assert.equal(split.task.offered_to,'helper');
  assert.equal(api.list(room).find(t=>t.id===parent.task.id).owner,parentOwner,'splitting does not reassign the parent card');
  assert.throws(()=>api.change(splitInput,'reviewer',room),/Refresh the open parent task/i,'retrying the same parent revision must not create a duplicate child');
  const childAccepted=api.change({action:'handoff_accept',id:split.task.id,revision:split.task.revision},'helper',room);
  assert.equal(childAccepted.task.owner,'helper');
  assert.equal(acceptedRuns.length,2,'accepting a partial handoff registers exactly one execution');
  assert.deepEqual(acceptedRuns[1],{taskId:split.task.id,memberId:'helper'});
  assert.equal(childAccepted.task.execution_member,'helper');
  assert.equal(childAccepted.task.execution_seq,7002);
  assert.throws(()=>api.change({action:'handoff_accept',id:split.task.id,revision:childAccepted.task.revision},'helper',room),/receiving participant/i,'a child offer cannot be accepted twice');
  assert.equal(acceptedRuns.length,2,'a repeated partial-handoff acceptance must not register another execution');
  const childReported=api.change({action:'handoff_complete',id:split.task.id,revision:childAccepted.task.revision,note:'Child implementation report.'},'helper',room);
  assert.equal(childReported.task.status,'verifying');
  const childVerified=api.change({action:'handoff_complete',id:split.task.id,revision:childReported.task.revision,note:'Parent review passed.'},'reviewer',room);
  assert.equal(childVerified.task.status,'done','the original parent owner can verify the child result');
  assert.equal(api.list(room).find(t=>t.id===parent.task.id).owner,parentOwner,'child completion leaves parent assignment unchanged');
  d.db.close();

  // A restart must retain the completed card and pending run identity, without creating another card.
  d=initDb(root);api=makeApi(d);
  const afterRestart=api.list(room).find(t=>t.id===created.task.id);
  assert.equal(afterRestart.mesh_uid,stableUid);
  assert.equal(afterRestart.status,'done');
  assert.equal(afterRestart.owner,'helper');
  const pendingAfterRestart=api.list(room).filter(t=>t.title==='Restarted scheduled task');
  assert.equal(pendingAfterRestart.length,1,'restart must not duplicate the scheduled task');
  assert.equal(pendingAfterRestart[0].mesh_run,stableRun,'restart preserves the scheduled run idempotency key');
  const childAfterRestart=api.list(room).filter(t=>t.parent_task===parent.task.id);
  assert.equal(childAfterRestart.length,1,'split retry must leave one child card');
  assert.equal(childAfterRestart[0].status,'done');
  assert.equal(api.list(room).find(t=>t.id===parent.task.id).owner,parentOwner);
  assert.equal(acceptedRuns.length,2,'reopening the task store does not schedule either accepted handoff again');
  d.db.close();
}
async function sharedRoomRoundTrip(direct=false){
  const {DatabaseSync}=require('node:sqlite');
  const {handleSharedRoom}=await import('./remote-site/shared-room.mjs');
  const db=new DatabaseSync(':memory:');
  function prepare(sql,args=[]){
    const stmt=db.prepare(sql);
    const run=()=>({meta:stmt.run(...args)});
    return {bind:(...values)=>prepare(sql,values),run,first:()=>stmt.get(...args),all:()=>({results:stmt.all(...args)})};
  }
  const adapter={prepare,async batch(ops){
    db.exec('BEGIN');
    try{const result=ops.map(op=>op.run());db.exec('COMMIT');return result;}
    catch(error){db.exec('ROLLBACK');throw error;}
  }};
  const origin='https://shared-room.test';
  const ownerPassword='test-only-owner-password';
  let dropAcknowledgement=false;
  const http=require('node:http');
  const server=http.createServer(async(req,res)=>{
    try{
      // This fixture exercises an installed client against a Site that has not yet been upgraded.
      if(!direct&&req.url.endsWith('/host')){
        res.writeHead(404,{'Content-Type':'application/json'}).end('{"error":{"code":"not_found"}}');
        return;
      }
      const chunks=[];
      for await(const piece of req)chunks.push(piece);
      let body=chunks.length?Buffer.concat(chunks):undefined;
      if(direct&&req.method==='PUT'&&req.url.endsWith('/host')){
        // Worker allows only private LAN addresses; run the two listeners on loopback.
        body=Buffer.from(body.toString().replaceAll('https://127.0.0.1:','https://192.168.253.17:'));
      }
      const headers=new Headers(req.headers);
      headers.delete('content-length');
      const response=await handleSharedRoom(new Request(origin+req.url,{
        method:req.method,headers,body
      }),adapter,req.headers.authorization==='Bearer '+ownerPassword);
      if(dropAcknowledgement&&req.method==='POST'&&req.url.endsWith('/events')){
        dropAcknowledgement=false;
        res.writeHead(503,{'Content-Type':'application/json'}).end('{}');
        return;
      }
      let responseBody=await response.text();
      if(direct&&req.url.endsWith('/host'))responseBody=responseBody.replaceAll('https://192.168.253.17:','https://127.0.0.1:');
      res.writeHead(response.status,Object.fromEntries(response.headers)).end(responseBody);
    }catch(error){res.writeHead(500).end(String(error));}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const relay='http://127.0.0.1:'+server.address().port;
  async function side(){
    const root=makeRoot();
    fs.writeFileSync(path.join(root,'shared-test-preload.cjs'),`
      const nativeFetch=global.fetch;
      global.fetch=(url,args)=>{
        const target=new URL(url);
        if(target.origin==='https://shared-room.test')return nativeFetch(process.env.SHARED_TEST_RELAY+target.pathname+target.search,args);
        return nativeFetch(url,args);
      };
    `);
    fs.writeFileSync(path.join(root,'local','remote-config.json'),JSON.stringify({site:origin,remoteMode:'off'}));
    startHub(root,{SHARED_TEST_RELAY:relay,...(direct?{AGENT_ROOM_SHARED_DIRECT_TEST:'1'}:{})});
    const cfg=await waitHubJson(root);
    const control=async(action,params={})=>{
      const response=await fetch(cfg.url+'/control',{method:'POST',headers:{
        Origin:cfg.url,Cookie:'agent_room='+new URL(cfg.browserUrl).searchParams.get('key'),'Content-Type':'application/json'
      },body:JSON.stringify({action,...params})});
      const data=await response.json();
      assert.ok(response.ok,data.error||String(response.status));
      return data;
    };
    return {control,root};
  }
  try{
    const {control:owner,root:ownerRoot}=await side();
    const {control:guest}=await side();
    const created=await owner('create',{name:'Test shared room'});
    const room=created.createdRoom||created.rooms.find(r=>r.name==='Test shared room').id;
    await owner('shared_room_create',{room,ownerPassword,displayName:'Owner'});
    const localDb=new DatabaseSync(path.join(ownerRoot,'local','rooms.db'));
    try{
      localDb.prepare("INSERT INTO members(id,room,name,state,paused) VALUES(?,?,?,'approved',0)").run('test-agent',room,'Test Agent');
      localDb.prepare("INSERT INTO cli_sessions(member,project,provider) VALUES(?,?,'codex')").run('test-agent',ownerRoot);
    }finally{localDb.close();}
    const {sharedInvite}=await owner('shared_invite_create',{room});
    const {joinedRoom}=await guest('shared_invite_accept',{inviteCode:sharedInvite.inviteCode,displayName:'Guest'});
    if(direct){
      // The owner fetches the roster periodically after the Site admits the guest.
      let guestState;
      for(let i=0;i<20;i++){
        guestState=await guest('shared_room_status',{room:joinedRoom});
        if(guestState.sharedRoom.connection==='lan')break;
        await new Promise(resolve=>setTimeout(resolve,1000));
      }
      assert.equal(guestState.sharedRoom.connection,'lan');
    }
    dropAcknowledgement=true;
    const pending=await guest('shared_room_send',{room:joinedRoom,text:'Guest message',request:'shared-test-retry'});
    assert.equal(pending.sharedRoom.pending,direct?0:1);
    const recovered=await guest('shared_retry',{room:joinedRoom});
    assert.equal(recovered.sharedRoom.pending,0);
    const received=await owner('shared_retry',{room});
    const inbound=received.messages.filter(m=>m.body==='Guest message'&&m.name==='Guest');
    assert.equal(inbound.length,1);
    assert.ok(received.deliveries.some(d=>d.seq===inbound[0].seq&&d.member==='test-agent'&&d.state==='context_only'));
    assert.equal(received.sharedRoom.participants[0].allowed,false);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM shared_events').get().n,direct?0:1);
    const pauseDb=new DatabaseSync(path.join(ownerRoot,'local','rooms.db'));
    try{pauseDb.prepare("UPDATE members SET paused=1 WHERE id='test-agent'").run();}
    finally{pauseDb.close();}
    await owner('user_message',{room,text:'Owner reply'});
    const reply=await guest('shared_retry',{room:joinedRoom});
    assert.equal(reply.messages.filter(m=>m.body==='Owner reply'&&m.name==='Owner').length,1);
    await owner('shared_revoke',{room,participant:received.sharedRoom.participants[0].id});
    assert.equal((await guest('shared_retry',{room:joinedRoom})).sharedRoom.status,'error');
  }finally{
    server.closeAllConnections();
    server.close();
    db.close();
  }
}
async function main(){
  await sharedRoomRoundTrip();
  await sharedRoomRoundTrip(true);
  console.log('Passed: shared room two-hub invite, message exchange, lost acknowledgement recovery, default agent deny, and revocation.');
  subagentParentCallRules();
  remoteShareDefaults();
  handoffIndependentAgentsAndRestart();
  const corruptRoot=makeRoot();
  const local=path.join(corruptRoot,'local');
  const dbFile=path.join(local,'rooms.db');
  fs.mkdirSync(local,{recursive:true});
  fs.writeFileSync(dbFile,'invalid SQLite database');
  const [corruptExit]=await once(startHub(corruptRoot),'exit');
  assert.equal(corruptExit,1);
  assert.match(fs.readFileSync(path.join(local,'startup-db-error.txt'),'utf8'),/rooms\.db/);
  assert.equal(fs.readFileSync(dbFile,'utf8'),'invalid SQLite database');
  await startsFromKoreanSpacedPath();
  await defaultRoomFolders();
  await portConflictRules();
  await relayHubAddressRules();
  await restoresFromBackup();
  await ignoresUnsafeBackup();
  await leavesRunningUpdaterAlone();
  console.log('Passed: assistant allow-list parity, subagent opt-out tag (NOT_CALL_PARENT), remote share-all default with preserved exclusions, delegated task handoff and verifier flow across restart, corrupt database notice, Korean/space path start, default room folders and reset, port-conflict fallback, relay hub-address rules, interrupted-update restore, unsafe-backup rejection, live-updater guard.');
}
main().catch(err=>{console.error(err);process.exitCode=1;}).finally(()=>{
  for(const p of procs)try{p.kill();}catch{}
  // Synchronous on purpose: an unref'd timer never fires once the process has nothing else to do (#130).
  for(const dir of cleanup)try{removeTempRoot(dir);}catch{}
});

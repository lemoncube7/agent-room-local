'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 공유 방 동급 PC 승계 통합 테스트 (작업 #40).
// 실제 허브 세 개(A, B, C)를 임시 폴더에서 띄우고, Site는 remote-site/shared-room.mjs 핸들러를 로컬 HTTP로 감싼 모의로 쓴다.
// 여기 적힌 기대 동작은 목표 동작이다. 아직 연결되지 않은 부분은 실패로 보고된다(이유 포함).
// 시나리오는 앞 단계 상태를 이어받으므로 순서대로 실행한다.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {DatabaseSync}=require('node:sqlite');
const http=require('node:http');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');

const ORIGIN='https://shared-room.test';
const OWNER_PASSWORD='election-test-owner-password';
const PRELOAD=[
  'const nativeFetch=global.fetch;',
  'global.fetch=(url,args)=>{',
  "  const target=new URL(url);",
  "  if(target.origin==='https://shared-room.test')return nativeFetch(process.env.SHARED_TEST_RELAY+target.pathname+target.search,args);",
  '  return nativeFetch(url,args);',
  '};'
].join('\n');
const procs=[],cleanup=[];
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=30000,label='condition'){
  const end=Date.now()+ms;
  let last;
  while(Date.now()<end){try{const v=await fn();if(v)return v;}catch(error){last=error;}await sleep(250);}
  throw Error('Timed out waiting for '+label+(last?' ('+last.message+')':''));
}

// ---- Site 모의: 핸들러를 직접 호출하는 HTTP 서버 -----------------------------------------------------------
let handleSharedRoom=null; // remote-site/shared-room.mjs는 ESM이라 main()에서 동적 import한다.
function sqlAdapter(db){
  function prepare(sql,args=[]){
    const stmt=db.prepare(sql);
    return {bind:(...values)=>prepare(sql,values),run:()=>({meta:stmt.run(...args)}),first:()=>stmt.get(...args),all:()=>({results:stmt.all(...args)})};
  }
  return {prepare,async batch(ops){
    db.exec('BEGIN');
    try{const result=ops.map(op=>op.run());db.exec('COMMIT');return result;}
    catch(error){db.exec('ROLLBACK');throw error;}
  }};
}
const siteDb=new DatabaseSync(':memory:');
const siteAdapter=sqlAdapter(siteDb);
const siteServer=http.createServer(async(req,res)=>{
  try{
    const chunks=[];
    for await(const piece of req)chunks.push(piece);
    const headers=new Headers(req.headers);
    headers.delete('content-length');
    const response=await handleSharedRoom(new Request(ORIGIN+req.url,{
      method:req.method,headers,body:chunks.length?Buffer.concat(chunks):undefined
    }),siteAdapter,req.headers.authorization==='Bearer '+OWNER_PASSWORD);
    res.writeHead(response.status,Object.fromEntries(response.headers)).end(await response.text());
  }catch(error){res.writeHead(500).end(String(error));}
});
const siteReady=new Promise(resolve=>siteServer.listen(0,'127.0.0.1',resolve));

// Site 쪽 상태 조회(테스트가 Site DB를 직접 읽는다).
const siteRow=serverRoom=>siteDb.prepare('SELECT leader,epoch,seq,hash FROM shared_elections WHERE room=?').get(serverRoom);
const backupCount=serverRoom=>siteDb.prepare('SELECT COUNT(*) AS n FROM shared_backup WHERE room=?').get(serverRoom).n;
const deviceIdByName=name=>siteDb.prepare('SELECT id FROM shared_devices WHERE name=?').get(name)?.id??null;
const leaderName=serverRoom=>{
  const row=siteRow(serverRoom);
  if(!row?.leader)return null;
  return siteDb.prepare('SELECT name FROM shared_devices WHERE id=?').get(row.leader)?.name??null;
};

// ---- 허브 프로세스 ---------------------------------------------------------------------------------------
function makeRoot(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-election-'));
  cleanup.push(root);
  for(const name of fs.readdirSync(__dirname)){
    if(/\.(cjs|mjs)$/.test(name)||name==='index.html'||name==='VERSION')fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
  }
  fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
  fs.mkdirSync(path.join(root,'.codex'));
  fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
  fs.mkdirSync(path.join(root,'local'),{recursive:true});
  return root;
}
async function bootSide(name,relay){
  const root=makeRoot();
  fs.writeFileSync(path.join(root,'shared-test-preload.cjs'),PRELOAD);
  fs.writeFileSync(path.join(root,'local','remote-config.json'),JSON.stringify({site:ORIGIN,remoteMode:'off'}));
  const side={name,root,child:null,cfg:null,room:null};
  side.start=async()=>{
    fs.rmSync(path.join(root,'local','hub.json'),{force:true});
    side.child=spawn(process.execPath,['--require',path.join(root,'shared-test-preload.cjs'),path.join(root,'hub.cjs')],{
      env:{...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,SHARED_TEST_RELAY:relay},stdio:['ignore','pipe','pipe'],windowsHide:true
    });
    procs.push(side.child);
    side.cfg=await until(()=>{try{return JSON.parse(fs.readFileSync(path.join(root,'local','hub.json'),'utf8'));}catch{return null;}},20000,name+' hub.json');
  };
  side.kill=()=>{if(side.child){side.child.kill();side.child=null;}};
  side.control=async(action,params={})=>{
    const response=await fetch(side.cfg.url+'/control',{method:'POST',headers:{
      Origin:side.cfg.url,Cookie:'agent_room='+new URL(side.cfg.browserUrl).searchParams.get('key'),'Content-Type':'application/json'
    },body:JSON.stringify({action,...params})});
    const data=await response.json();
    assert.ok(response.ok,data.error||String(response.status));
    return data;
  };
  // 이 PC가 방에서 받은 테스트 메시지 본문(SH-n)을 순서대로 돌려준다.
  side.bodies=async()=>{
    const data=await side.control('shared_retry',{room:side.room});
    return data.messages.map(m=>m.body).filter(body=>/^SH-\d+$/.test(body));
  };
  side.send=(text)=>side.control('shared_room_send',{room:side.room,text,request:'req-'+text});
  side.link=()=>{
    const db=new DatabaseSync(path.join(root,'local','rooms.db'));
    try{return db.prepare('SELECT server_room,device_key FROM shared_room_links WHERE room=?').get(side.room);}
    finally{db.close();}
  };
  return side;
}

// ---- 시나리오 실행 -----------------------------------------------------------------------------------------
const results=[];
async function scenario(title,fn){
  try{await fn();results.push({ok:true,title});console.log('PASS',title);}
  catch(error){
    const reason=String(error.message||error).split('\n')[0];
    results.push({ok:false,title,reason});
    console.log('FAIL',title,'\n     이유:',reason);
  }
}
const sameList=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const expectedBodies=n=>Array.from({length:n},(_,i)=>'SH-'+(i+1));

async function main(){
  ({handleSharedRoom}=await import('./remote-site/shared-room.mjs'));
  await siteReady;
  const relay='http://127.0.0.1:'+siteServer.address().port;
  const A=await bootSide('A',relay),B=await bootSide('B',relay),C=await bootSide('C',relay);
  const sides=[A,B,C];

  // 준비: A가 방을 만들고 B, C가 초대 코드로 들어온다.
  await A.start();
  const created=await A.control('create',{name:'Election test'});
  A.room=created.createdRoom||created.rooms.find(r=>r.name==='Election test').id;
  await A.control('shared_room_create',{room:A.room,ownerPassword:OWNER_PASSWORD,displayName:'A',deviceName:'PC-A'});
  const serverRoom=A.link().server_room;
  for(const [side,deviceName] of [[B,'PC-B'],[C,'PC-C']]){
    await side.start();
    const {sharedInvite}=await A.control('shared_invite_create',{room:A.room});
    const joined=await side.control('shared_invite_accept',{inviteCode:sharedInvite.inviteCode,displayName:side.name,deviceName});
    side.room=joined.joinedRoom;
  }
  const leaderOf=()=>leaderName(serverRoom);
  // Site 선출 상태가 없으면 허브가 아직 선출 모드로 동작하지 않는 것이므로, 이유를 분명히 보고한다.
  const requireMesh=()=>assert.ok(siteRow(serverRoom),'Site에 선출 상태(shared_elections)가 없다: 허브가 선출 API를 아직 호출하지 않음(legacy 모드)');

  // 1) A가 허브일 때 세 PC가 대화하고 순번이 같다.
  await scenario('1. A가 허브일 때 세 PC가 대화하고 순번이 같다', async()=>{
    await A.send('SH-1');
    await B.send('SH-2');
    await C.send('SH-3');
    for(const side of sides) await until(async()=>sameList(await side.bodies(),expectedBodies(3)),30000,side.name+' 메시지 3개');
    requireMesh();
    assert.equal(leaderOf(),'PC-A','허브는 먼저 켜진 PC A여야 한다');
    assert.equal(siteRow(serverRoom).seq,3,'Site 확정 순번이 3이어야 한다');
  });

  // 2) A를 끄면 B나 C가 승계하고 순번이 이어지며 중복과 누락이 없다.
  await scenario('2. A를 끄면 B나 C가 승계하고 순번이 이어진다', async()=>{
    requireMesh();
    const epochBefore=siteRow(serverRoom).epoch;
    A.kill();
    await B.send('SH-4');
    await C.send('SH-5');
    await until(async()=>{const name=leaderOf();return name&&name!=='PC-A';},60000,'승계한 허브');
    assert.ok(siteRow(serverRoom).epoch>epochBefore,'승계하면 epoch가 올라야 한다');
    for(const side of [B,C]) await until(async()=>sameList(await side.bodies(),expectedBodies(5)),45000,side.name+' 메시지 5개(중복·누락 없음)');
    assert.equal(siteRow(serverRoom).seq,5,'확정 순번이 5여야 한다');
  });

  // 3) A가 돌아오면 옛 epoch 쓰기는 거부되고 A는 참여 PC로 따라온다.
  await scenario('3. A가 돌아오면 옛 epoch 쓰기는 거부되고 A는 참여 PC로 따라온다', async()=>{
    requireMesh();
    const staleEpoch=siteRow(serverRoom).epoch-1;
    await A.start();
    const link=A.link();
    const attempt=await handleSharedRoom(new Request(ORIGIN+'/api/shared/v1/rooms/'+link.server_room+'/checkpoint',{
      method:'POST',headers:{authorization:'Bearer '+link.device_key,'content-type':'application/json'},
      body:JSON.stringify({epoch:staleEpoch,previousSeq:5,previousHash:siteRow(serverRoom).hash,seq:6,hash:'a'.repeat(64)})
    }),siteAdapter,false);
    assert.ok(attempt.status>=400,'옛 epoch 쓰기는 거부되어야 한다(실제 '+attempt.status+')');
    assert.notEqual(leaderOf(),'PC-A','돌아온 A가 다시 허브가 되면 안 된다');
    await A.send('SH-6');
    await until(async()=>sameList(await A.bodies(),expectedBodies(6)),60000,'A가 SH-6까지 따라옴');
    assert.equal(siteRow(serverRoom).seq,6,'A의 메시지는 확정 순번 6으로 들어가야 한다');
  });

  // 4) 한 대만 남았을 때 보낸 글은 Site 복구 사본에 남고, 다른 PC가 돌아와 저장한 뒤에는 Site에서 지워진다.
  await scenario('4. 한 대만 남았을 때 보낸 글은 Site 복구 사본에 남고, 저장된 뒤 지워진다', async()=>{
    requireMesh();
    C.kill();
    A.kill();
    await B.send('SH-7');
    await until(async()=>sameList(await B.bodies(),expectedBodies(7)),60000,'B 단독 확정 SH-7');
    await until(async()=>backupCount(serverRoom)>=1,30000,'Site 복구 사본');
    await C.start();
    await until(async()=>sameList(await C.bodies(),expectedBodies(7)),60000,'C가 SH-7 저장');
    await until(async()=>backupCount(serverRoom)===0,30000,'Site 복구 사본 삭제');
  });

  // 5) 모두 끈 뒤 Site에 남은 글이 처음 켜진 PC에 반영된다.
  await scenario('5. 모두 끈 뒤 Site에 남은 글이 처음 켜진 PC에 반영된다', async()=>{
    C.kill();
    await B.send('SH-8');
    // 방금 끈 C가 Site에서 살아 있는 PC로 보이는 동안은 과반이 안 되므로, 단독 확정과 복구 사본 저장을 기다린다.
    await until(async()=>backupCount(serverRoom)>=1,60000,'B 단독 확정과 Site 복구 사본');
    B.kill();
    // 처음 켜진 PC는 확정된 앞부분(SH-1~7)을 갖고 있어야 한다. A는 SH-7 전에 꺼졌으므로 C가 먼저 켜진다.
    await C.start();
    await until(async()=>sameList(await C.bodies(),expectedBodies(8)),60000,'C가 SH-8까지 반영');
    // 앞부분을 모르는 A는 C에서 이어받는다. 이 뒤에 C를 끄고 시나리오 6으로 간다.
    await A.start();
    await until(async()=>sameList(await A.bodies(),expectedBodies(8)),60000,'A가 SH-8까지 반영');
    C.kill();
  });

  // 6) 내보낸 기기는 허브가 바뀐 뒤에도 차단된다.
  await scenario('6. 내보낸 기기는 허브가 바뀐 뒤에도 차단된다', async()=>{
    requireMesh();
    const info=await A.control('shared_retry',{room:A.room});
    const cPerson=info.sharedRoom.participants.find(p=>p.displayName==='C');
    assert.ok(cPerson,'C 참여자를 찾을 수 없음');
    await A.control('shared_revoke',{room:A.room,participant:cPerson.id});
    await C.start();
    A.kill();
    await B.start();
    await until(async()=>leaderOf()==='PC-B',60000,'허브가 B로 승계');
    let rejected=false;
    try{await C.send('SH-9');}catch{rejected=true;}
    if(!rejected){
      await until(async()=>(await C.control('shared_retry',{room:C.room})).sharedRoom.status==='error',30000,'C 차단 상태');
    }
    await sleep(3000);
    assert.ok(!(await B.bodies()).includes('SH-9'),'차단된 C의 SH-9가 B에 확정되면 안 된다');
  });

  // 7) 첨부 파일은 과반 PC에 저장된 뒤에만 확정되고, 다른 PC에서도 열린다.
  await scenario('7. 첨부 파일이 허브와 다른 PC에 복제된다', async()=>{
    requireMesh();
    await A.start();
    await until(async()=>(await A.control('shared_retry',{room:A.room})).sharedRoom.status==='ok',60000,'A 연결');
    const content='election attachment';
    await B.control('shared_room_send',{room:B.room,text:'SH-file',request:'req-SH-file',
      attachments:[{name:'note.txt',data:Buffer.from(content).toString('base64')}]});
    const received=await until(async()=>{
      const data=await A.control('shared_retry',{room:A.room});
      return data.messages.find(m=>/^SH-file/.test(m.body)&&/note\.txt/.test(m.body));
    },60000,'A가 첨부 메시지를 받음');
    const stored=/note\.txt: (.+)$/m.exec(received.body)?.[1];
    assert.ok(stored&&fs.existsSync(stored),'A에 첨부 파일이 저장되어야 한다');
    assert.equal(fs.readFileSync(stored,'utf8'),content);
  });
}

main()
  .catch(error=>{results.push({ok:false,title:'준비 단계',reason:String(error.message||error).split('\n')[0]});console.log('준비 실패:',error.message);})
  .finally(()=>{
    for(const child of procs)try{child.kill();}catch{}
    siteServer.close();
    const passed=results.filter(r=>r.ok).length;
    console.log('\n요약: '+passed+'/'+results.length+' 통과');
    for(const r of results)if(!r.ok)console.log('- 실패: '+r.title+' — '+r.reason);
    for(const dir of cleanup)try{removeTempRoot(dir);}catch{}
    process.exitCode=results.every(r=>r.ok)?0:1;
  });

'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 서로 다른 네트워크의 두 PC: 허브는 참여 PC의 주소에 접속할 수 없고, 참여 PC만 허브에 접속할 수 있다.
// 참여 PC가 허브에서 대기 항목을 가져가 저장·확인해야 과반(2대 중 2대)이 채워진다.
// 실행: node shared-pull-ack-test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {setTimeout: delay} = require('node:timers/promises');
const {createRoutes, packFiles} = require('./shared-route.cjs');
const {createClient, enqueue} = require('./shared-sync.cjs');

function sqliteSite(db) {
  const prepare = (sql,args=[]) => {
    const statement = db.prepare(sql);
    const run = () => ({meta:statement.run(...args)});
    return {bind:(...values)=>prepare(sql,values),run,first:()=>statement.get(...args),all:()=>({results:statement.all(...args)})};
  };
  return {prepare,async batch(operations) {
    db.exec('BEGIN');
    try { const results = operations.map(operation=>operation.run()); db.exec('COMMIT'); return results; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }};
}

function openPc(directory, credential, name, role) {
  fs.mkdirSync(directory,{recursive:true});
  const db = new DatabaseSync(path.join(directory,'room.db'));
  db.exec(`
    CREATE TABLE shared_room_cursors(room TEXT PRIMARY KEY,cursor INTEGER NOT NULL);
    CREATE TABLE shared_room_events(room TEXT NOT NULL,seq INTEGER NOT NULL,
      event_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(room,seq),UNIQUE(room,event_id));
    CREATE TABLE shared_room_outbox(room TEXT NOT NULL,request_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(room,request_id));
    CREATE TABLE shared_room_links(room TEXT PRIMARY KEY,server_room TEXT NOT NULL,device TEXT NOT NULL,
      device_key TEXT NOT NULL,participant TEXT NOT NULL,display_name TEXT NOT NULL,role TEXT NOT NULL);
  `);
  const link = {room:name+'-local',server_room:credential.roomId,device:credential.deviceId,device_key:credential.deviceKey,
    participant:credential.participantId,display_name:name,role,hydrated:true};
  db.prepare('INSERT INTO shared_room_links VALUES(?,?,?,?,?,?,?)')
    .run(link.room,link.server_room,link.device,link.device_key,link.participant,link.display_name,link.role);
  const routes = createRoutes({db,local:directory,mesh:true});
  return {db,link,routes,
    sync:client=>routes.run(link,client),
    add:(requestId,text,files)=>enqueue(db,link.server_room,{requestId,text,kind:'message',...(files?{files}:{})}),
    texts:()=>db.prepare('SELECT payload FROM shared_room_events WHERE room=? ORDER BY seq').all(link.server_room).map(row=>JSON.parse(row.payload).text),
    pending:()=>db.prepare('SELECT COUNT(*) n FROM shared_room_outbox WHERE room=?').get(link.server_room).n,
    async close() { await routes.close(); db.close(); }};
}

async function main() {
  process.env.AGENT_ROOM_SHARED_DIRECT_TEST = '1';
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'shared-pull-ack-'));
  const siteDb = new DatabaseSync(':memory:');
  let hub,guest;
  try {
    const {handleSharedRoom} = await import('./remote-site/shared-room.mjs');
    const d1 = sqliteSite(siteDb);
    const ownerPassword = 'fixture-owner-password';
    let hubKey, guestAddress = 'https://10.255.255.1:'; // 아무도 응답하지 않는 주소: 참여 PC로의 접속이 막힌 상황
    // Site는 사설 주소만 받으므로 루프백을 바꿔 올리고, 허브 주소만 되돌려 준다.
    const client = createClient('https://fixture.invalid',async (target,options)=>{
      let body = options.body;
      if (new URL(target).pathname.endsWith('/election') && options.method==='POST') {
        const mine = options.headers.Authorization==='Bearer '+hubKey ? 'https://192.168.1.2:' : guestAddress;
        body = body.replaceAll('https://127.0.0.1:',mine);
      }
      const request = new Request(target,{...options,body});
      const response = await handleSharedRoom(request,d1,request.headers.get('authorization')==='Bearer '+ownerPassword);
      const text = await response.text();
      return new Response(text.replaceAll('https://192.168.1.2:','https://127.0.0.1:'),{status:response.status,headers:response.headers});
    });
    const ownerId = await client.create(ownerPassword,{name:'Pull ack',displayName:'Hub',deviceName:'Hub PC'});
    hubKey = ownerId.deviceKey;
    const invite = await client.invite(ownerId.roomId,ownerId.deviceKey,60);
    const guestId = await client.join(ownerId.roomId,{inviteToken:invite.inviteToken,displayName:'Guest',deviceName:'Guest PC'});
    hub = openPc(path.join(base,'hub'),ownerId,'Hub','owner');
    guest = openPc(path.join(base,'guest'),guestId,'Guest','member');
    assert.equal((await hub.sync(client)).path,'hub');
    await guest.sync(client);
    await hub.sync(client);

    // 허브 화면처럼 두 PC가 각자 순환을 돈다.
    async function settle(done,label,ms=30000) {
      const end = Date.now()+ms;
      let running = true;
      const loop = async pc=>{ while (running) { await pc.sync(client).catch(()=>{}); await delay(500); } };
      const loops = [loop(hub),loop(guest)];
      try {
        while (!done()) { assert.ok(Date.now()<end,'Timed out: '+label); await delay(100); }
      } finally { running = false; await Promise.all(loops); }
    }
    const both = (...texts) => () => [hub,guest].every(pc=>JSON.stringify(pc.texts())===JSON.stringify(texts));

    guest.add('from-guest','guest message');
    await settle(()=>guest.pending()===0 && both('guest message')(),'참여 PC가 보낸 글 확정');
    hub.add('from-hub','hub message');
    await settle(()=>hub.pending()===0 && both('guest message','hub message')(),'허브가 보낸 글 확정');
    const content = Buffer.from('attachment across networks');
    guest.add('guest-file','with file',packFiles([{name:'a.txt',data:content.toString('base64')}]));
    await settle(()=>guest.pending()===0 && both('guest message','hub message','with file')(),'첨부 글 확정');
    console.log('Passed: a hub that cannot reach the other PC still commits through follower pull acknowledgements (text both ways, attachment).');
  } finally {
    await Promise.all([hub?.close(),guest?.close()]);
    siteDb.close();
    removeTempRoot(base);
  }
}

main().catch(error=>{console.error(error.message||error);process.exitCode=1;});

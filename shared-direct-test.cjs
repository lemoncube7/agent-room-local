'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {setTimeout: delay} = require('node:timers/promises');
const {createRoutes, packFiles} = require('./shared-route.cjs');
const {pinnedJson} = require('./shared-tls.cjs');
const {createClient, cursor, enqueue} = require('./shared-sync.cjs');

function sqliteSite(db) {
  const prepare = (sql,args=[]) => {
    const statement = db.prepare(sql);
    const run = () => ({meta:statement.run(...args)});
    return {
      bind:(...values)=>prepare(sql,values),
      run,
      first:()=>statement.get(...args),
      all:()=>({results:statement.all(...args)})
    };
  };
  return {
    prepare,
    async batch(operations) {
      db.exec('BEGIN');
      try {
        const results = operations.map(operation=>operation.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  };
}

function openPc(directory, credential, role) {
  fs.mkdirSync(directory,{recursive:true});
  const db = new DatabaseSync(path.join(directory,'room.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_room_cursors(room TEXT PRIMARY KEY,cursor INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_room_events(room TEXT NOT NULL,seq INTEGER NOT NULL,
      event_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(room,seq),UNIQUE(room,event_id));
    CREATE TABLE IF NOT EXISTS shared_room_outbox(room TEXT NOT NULL,
      request_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(room,request_id));
    CREATE TABLE IF NOT EXISTS shared_room_links(room TEXT PRIMARY KEY,server_room TEXT NOT NULL,
      device TEXT NOT NULL,device_key TEXT NOT NULL,participant TEXT NOT NULL,
      display_name TEXT NOT NULL,role TEXT NOT NULL);
  `);
  const link = {
    room:role+'-local', server_room:credential.roomId, device:credential.deviceId,
    device_key:credential.deviceKey, participant:credential.participantId,
    display_name:role==='owner'?'Owner':'Guest', role, hydrated:true
  };
  db.prepare('INSERT OR IGNORE INTO shared_room_links VALUES(?,?,?,?,?,?,?)')
    .run(link.room,link.server_room,link.device,link.device_key,link.participant,link.display_name,link.role);
  let updates = 0;
  const routes = createRoutes({db,local:directory,notify:()=>updates++});
  return {
    db,link,routes,
    sync:client=>routes.run(link,client),
    add:(requestId,text,files)=>enqueue(db,link.server_room,{requestId,text,kind:'message',...(files?{files}:{})}),
    history:()=>db.prepare('SELECT payload FROM shared_room_events WHERE room=? ORDER BY seq')
      .all(link.server_room).map(row=>JSON.parse(row.payload)),
    pending:()=>db.prepare('SELECT COUNT(*) n FROM shared_room_outbox WHERE room=?').get(link.server_room).n,
    updates:()=>updates,
    readAttachment(event) {
      const reference = event.attachments[0];
      const filename = event.eventId+'-'+reference.id.slice(0,16)+'-'+reference.name;
      const cached = path.join(directory,'uploads',filename);
      assert.ok(routes.attachmentText(link,event).includes(reference.name+': '+cached));
      return fs.readFileSync(cached);
    },
    async close() { await routes.close(); db.close(); }
  };
}

async function until(predicate, description) {
  const end = Date.now()+5000;
  while (!predicate()) {
    if (Date.now()>=end) assert.fail('Timed out: '+description);
    await delay(20);
  }
}

async function main() {
  process.env.AGENT_ROOM_SHARED_DIRECT_TEST = '1';
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'shared-direct-test-'));
  const siteDb = new DatabaseSync(':memory:');
  let owner,guest,leaving;
  try {
    const {handleSharedRoom} = await import('./remote-site/shared-room.mjs');
    const d1 = sqliteSite(siteDb);
    const ownerPassword = 'fixture-owner-password';
    let siteOnline = true;
    let siteCalls = 0;
    const queueUploads = [];
    const client = createClient('https://fixture.invalid',async (target,options)=>{
      siteCalls++;
      if (!siteOnline) throw Error('Fixture Site is offline');
      const pathname = new URL(target).pathname;
      const hostRoute = pathname.endsWith('/host');
      const publishHost = hostRoute && options.method==='PUT';
      let body = options.body;
      if (pathname.endsWith('/queue') && options.method==='POST') queueUploads.push(JSON.parse(body));
      // Keep the production Worker validation and bind the test listener only to loopback.
      if (publishHost) {
        const value = JSON.parse(body);
        value.candidates = value.candidates.map(candidate=>({...candidate,
          origin:candidate.origin.replace('127.0.0.1','192.168.1.2')}));
        body = JSON.stringify(value);
      }
      const request = new Request(target,{...options,body});
      const response = await handleSharedRoom(request,d1,request.headers.get('authorization')==='Bearer '+ownerPassword);
      if (!hostRoute || !response.ok) return response;
      const result = await response.json();
      if (result.host) result.host.candidates = result.host.candidates.map(candidate=>({...candidate,
        origin:candidate.origin.replace('192.168.1.2','127.0.0.1')}));
      return Response.json(result,{status:response.status});
    });
    const ownerId = await client.create(ownerPassword,{name:'Shared test',displayName:'Owner',deviceName:'Owner PC'});
    const room = ownerId.roomId;
    const invite = await client.invite(room,ownerId.deviceKey,60);
    const guestId = await client.join(room,{inviteToken:invite.inviteToken,displayName:'Guest',deviceName:'Guest PC'});
    const extraInvite = await client.invite(room,ownerId.deviceKey,60);
    const leavingId = await client.join(room,{inviteToken:extraInvite.inviteToken,displayName:'Leaving',deviceName:'Third PC'});
    const legacy = await client.send(room,guestId.deviceKey,{kind:'message',requestId:'legacy',text:'Site history'});

    const ownerDir = path.join(base,'owner');
    owner = openPc(ownerDir,ownerId,'owner');
    guest = openPc(path.join(base,'guest'),guestId,'member');
    leaving = openPc(path.join(base,'leaving'),leavingId,'member');
    assert.equal((await owner.sync(client)).path,'host');
    assert.equal((await guest.sync(client)).path,'lan');
    assert.equal((await leaving.sync(client)).path,'lan');
    assert.deepEqual(guest.history(),[legacy.event]);
    const {host} = await client.host(room,guestId.deviceKey);
    assert.equal(host.legacyEnd,1);
    await assert.rejects(client.send(room,guestId.deviceKey,{kind:'message',requestId:'old',text:'Old client'}),
      {status:409,code:'host_mode_required'});

    siteOnline = false;
    const siteCallsBefore = siteCalls;
    const smallAttachment = Buffer.from('Owner attachment only on the direct connection.');
    const ownerFiles = packFiles([{name:'owner.txt',data:smallAttachment.toString('base64')}]);
    owner.add('direct-owner','Owner direct',ownerFiles);
    guest.add('direct-guest','Guest direct');
    assert.equal((await owner.sync(client)).path,'host');
    assert.equal((await guest.sync(client)).path,'lan');
    assert.equal(siteCalls,siteCallsBefore);
    assert.deepEqual(guest.history().map(event=>event.seq),[1,2,3]);
    assert.deepEqual(guest.history(),owner.history());
    assert.deepEqual(guest.readAttachment(guest.history()[1]),smallAttachment);

    const directOrigin = host.candidates[0].origin;
    const directRoute = '/shared-direct/v1/rooms/'+room+'/events';
    const guestAuth = {key:guestId.deviceKey};
    await assert.rejects(pinnedJson(directOrigin,host.fingerprint,'/tool',{...guestAuth,method:'POST',body:{action:'list_rooms'}}),
      {status:404});
    await assert.rejects(pinnedJson(directOrigin,'0'.repeat(64),directRoute,guestAuth),
      {code:'SHARED_TLS_PIN_MISMATCH'});

    const lostAck = {kind:'message',requestId:'lost-ack',text:'Committed before the disconnect'};
    guest.add(lostAck.requestId,lostAck.text);
    // The server commits the send, but the guest's durable outbox never sees its acknowledgement.
    await pinnedJson(directOrigin,host.fingerprint,directRoute,{...guestAuth,method:'POST',body:lostAck});
    const committed = owner.history().at(-1);
    assert.equal(committed.requestId,lostAck.requestId);
    assert.equal(guest.pending(),1);
    await owner.close();
    owner = null;

    siteOnline = true;
    guest.add('queued','Queued during host outage');
    const fullAttachment = Buffer.alloc(8*1024*1024,0x5a);
    const guestFile = {name:'guest.bin',data:fullAttachment.toString('base64')};
    const guestFiles = packFiles([guestFile]);
    assert.throws(()=>packFiles([guestFile,{name:'extra.txt',data:'YQ=='}]));
    guest.add('queued-file','',guestFiles);
    assert.equal((await guest.sync(client)).path,'queued');
    assert.equal((await guest.sync(client)).path,'queued');
    assert.equal(guest.pending(),3);
    assert.equal(cursor(guest.db,room),3);
    const {items:waiting} = await client.pending(room,ownerId.deviceKey);
    assert.deepEqual(waiting.map(item=>item.requestId),['lost-ack','queued']);
    assert.equal(queueUploads.length,2,'Site queue is written once per acknowledged outgoing message');
    assert.ok(queueUploads.every(item=>item.requestId!=='queued-file' && !('files' in item)));

    owner = openPc(ownerDir,ownerId,'owner');
    assert.equal((await owner.sync(client)).path,'host');
    await until(()=>owner.updates()>0,'owner refresh and fallback queue acknowledgement');
    assert.deepEqual((await client.pending(room,ownerId.deviceKey)).items,[]);
    assert.equal((await guest.sync(client)).path,'lan');
    assert.equal(guest.pending(),0);
    assert.deepEqual(guest.history().map(event=>event.seq),[1,2,3,4,5,6]);
    assert.deepEqual(guest.history(),owner.history());
    assert.deepEqual(guest.history()[3],committed);
    assert.equal(guest.history()[4].requestId,'queued');
    const deliveredAttachment = guest.history()[5];
    assert.equal(deliveredAttachment.requestId,'queued-file');
    assert.deepEqual(deliveredAttachment.attachments,[{id:guestFiles[0].id,name:guestFile.name,size:fullAttachment.length}]);
    assert.deepEqual(owner.readAttachment(deliveredAttachment),fullAttachment);
    assert.deepEqual(guest.readAttachment(deliveredAttachment),fullAttachment);

    // The owner can revoke an existing device immediately, even while the Site is offline.
    siteOnline = false;
    assert.deepEqual(await leaving.routes.leave(leaving.link,client),{ok:true});
    await assert.rejects(leaving.sync(client),{status:403});
    await owner.routes.revoke(owner.link,client,guestId.participantId);
    await assert.rejects(pinnedJson(directOrigin,host.fingerprint,directRoute,guestAuth),{status:403});
    await assert.rejects(guest.sync(client),{status:403});
    console.log('Passed: TLS direct messages and attachments, 8 MiB app limit, local-only attachment retry, fallback queue recovery with lost ACK, hub API isolation, local leave and revocation.');
  } finally {
    await Promise.all([owner?.close(),guest?.close(),leaving?.close()]);
    siteDb.close();
    removeTempRoot(base);
  }
}

main().catch(error=>{console.error(error);process.exitCode=1;});

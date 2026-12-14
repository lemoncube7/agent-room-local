'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {createReplicationJournal,digestEntry,digestData,genesisHash} = require('./shared-replication.cjs');

const room = 'fixture-room';
const temp = fs.mkdtempSync(path.join(os.tmpdir(),'shared-replication-'));
const connections = new Set();

function open(file=':memory:') {
  const db=new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_room_events(room TEXT,seq INTEGER,event_id TEXT,payload TEXT,
      PRIMARY KEY(room,seq),UNIQUE(room,event_id));
    CREATE TABLE IF NOT EXISTS shared_room_cursors(room TEXT PRIMARY KEY,cursor INTEGER);
    CREATE TABLE IF NOT EXISTS shared_room_links(room TEXT PRIMARY KEY,applied INTEGER);
    INSERT OR IGNORE INTO shared_room_links VALUES('fixture-room',0);
    CREATE TABLE IF NOT EXISTS fixture_control(room TEXT, payload TEXT);
    CREATE TABLE IF NOT EXISTS fixture_data(room TEXT, payload TEXT);
  `);
  connections.add(db);
  return db;
}

function close(db) {
  db.close();
  connections.delete(db);
}

function message(seq,text,requestId='request-'+seq) {
  return {roomId:room,seq,eventId:'event-'+seq,kind:'message',deviceId:'device',requestId,text};
}

function entry(epoch,seq,previousHash,event,dataDigest=null) {
  const proposed={epoch,seq,previousHash,event,dataDigest};
  return {...proposed,hash:digestEntry(proposed)};
}

function point({epoch,seq,hash}) {
  return {epoch,seq,hash};
}

function appendLegacy(db,event) {
  db.prepare('INSERT INTO shared_room_events VALUES(?,?,?,?)').run(room,event.seq,event.eventId,JSON.stringify(event));
  db.prepare('INSERT INTO shared_room_cursors VALUES(?,?) ON CONFLICT(room) DO UPDATE SET cursor=excluded.cursor').run(room,event.seq);
}

try {
  const filename=path.join(temp,'durable.db');
  let db=open(filename);
  let journal=createReplicationJournal(db);
  assert.deepEqual(journal.bootstrap(room),{epoch:0,seq:0,hash:genesisHash});
  const aborted=entry(1,1,genesisHash,message(1,'Staged but not committed'));
  assert.throws(()=>journal.stage(room,aborted),/Unaccepted replication epoch/);
  journal.observeEpoch(room,1);
  assert.deepEqual(journal.stage(room,aborted),aborted);
  assert.deepEqual(journal.stage(room,aborted),aborted);
  assert.deepEqual(journal.read(room),[]);
  close(db);

  db=open(filename);
  journal=createReplicationJournal(db);
  assert.deepEqual(journal.bootstrap(room),{epoch:0,seq:0,hash:genesisHash});
  assert.deepEqual(journal.pending(room),aborted);
  journal.observeEpoch(room,2);
  assert.throws(()=>journal.promote(room,point(aborted)),/Stale replication checkpoint/);
  assert.throws(()=>journal.stage(room,aborted),/Unaccepted replication epoch/);
  const committed=entry(2,1,genesisHash,message(1,'Committed from the new hub'));
  assert.throws(()=>journal.stage(room,{...committed,hash:genesisHash}),/hash does not match/);
  journal.stage(room,committed);
  assert.throws(()=>journal.promote(room,{...point(committed),hash:aborted.hash}),/does not match the staged/);
  assert.deepEqual(journal.getHead(room),{epoch:0,seq:0,hash:genesisHash});
  assert.deepEqual(journal.promote(room,point(committed)),point(committed));
  assert.deepEqual(journal.promote(room,point(committed)),point(committed));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shared_room_events').get().n,1);
  assert.equal(db.prepare('SELECT cursor FROM shared_room_cursors WHERE room=?').get(room).cursor,1);
  assert.equal(db.prepare('SELECT applied FROM shared_room_links WHERE room=?').get(room).applied,0);
  assert.deepEqual(journal.read(room,0),[committed]);
  assert.deepEqual(journal.findRequest(room,committed.event.deviceId,committed.event.requestId),committed.event);
  assert.equal(journal.findRequest(room,'different-device',committed.event.requestId),null);
  const reused=entry(2,2,committed.hash,message(2,'Duplicate input',committed.event.requestId));
  assert.throws(()=>journal.stage(room,reused),/already committed/);
  close(db);

  const owner=open();
  const follower=open();
  const legacy=message(1,'Existing legacy history');
  appendLegacy(owner,legacy);
  appendLegacy(follower,Object.fromEntries(Object.entries(legacy).reverse()));
  const ownerJournal=createReplicationJournal(owner);
  const followerJournal=createReplicationJournal(follower,{
    applyControl:(id,event)=>follower.prepare('INSERT INTO fixture_control VALUES(?,?)').run(id,event.participantId),
    stageData:(id,_entry,data)=>{
      if(data)follower.prepare('INSERT INTO fixture_data VALUES(?,?)').run(id,JSON.stringify(data));
    }
  });
  const legacyHead=ownerJournal.bootstrap(room);
  assert.equal(legacyHead.seq,1);
  assert.deepEqual(followerJournal.bootstrap(room),legacyHead);
  const second=entry(1,2,legacyHead.hash,{roomId:room,seq:2,eventId:'event-2',kind:'revoke',participantId:'revoked-person'});
  const data={content:'Fixture attachment'};
  const third=entry(3,3,second.hash,message(3,'Across epochs'),digestData(data));
  followerJournal.observeEpoch(room,3);
  assert.throws(()=>followerJournal.recover(room,{...point(third),hash:second.hash},[{entry:second},{entry:third,data}]),/does not match checkpoint/);
  assert.throws(()=>followerJournal.recover(room,point(third),[{entry:second},{entry:third,data:{content:'wrong'}}]),/data hash/);
  assert.equal(follower.prepare('SELECT COUNT(*) AS n FROM fixture_control').get().n,0);
  assert.deepEqual(followerJournal.getHead(room),legacyHead);
  assert.deepEqual(followerJournal.recover(room,point(third),[{entry:second},{entry:third,data}]),point(third));
  assert.deepEqual(followerJournal.read(room,1),[second,third]);
  assert.equal(follower.prepare('SELECT payload FROM fixture_control').get().payload,'revoked-person');
  assert.deepEqual(JSON.parse(follower.prepare('SELECT payload FROM fixture_data').get().payload),data);
  assert.equal(follower.prepare('SELECT applied FROM shared_room_links WHERE room=?').get(room).applied,0);

  const incomplete=open();
  appendLegacy(incomplete,message(2,'Missing prefix'));
  assert.throws(()=>createReplicationJournal(incomplete).bootstrap(room),/incomplete shared history/);
  console.log('Passed: legacy hash agreement, durable staging, stale epoch, checkpoint mismatch rollback, duplicate promotion, attachment digest, cross-epoch recovery, and separate projection cursor.');
} finally {
  for(const db of connections) db.close();
  removeTempRoot(temp);
}

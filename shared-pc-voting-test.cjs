'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');

const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {createDirect} = require('./shared-direct.cjs');
const {createPcRoom} = require('./shared-pc-room.cjs');
const {createReplicationJournal} = require('./shared-replication.cjs');
const {pinnedJson} = require('./shared-tls.cjs');
const {createVoteStore} = require('./shared-vote.cjs');

const room = 'room-a';
const digest = value => createHash('sha256').update(value).digest('hex');
const base = {term:0,seq:0,hash:'0'.repeat(64)};
const keys = {a:digest('fixture device a'),b:digest('fixture device b')};
const roster = Object.entries(keys).map(([deviceId,key])=>({
  deviceId,participantId:'person-'+deviceId,displayName:deviceId,keyHash:digest(key),revoked:false
}));

function openPc(directory,id,request) {
  fs.mkdirSync(directory,{recursive:true});
  const db = new DatabaseSync(path.join(directory,'room.db'));
  db.exec(`CREATE TABLE shared_room_cursors(room TEXT PRIMARY KEY,cursor INTEGER NOT NULL);
    CREATE TABLE shared_room_events(room TEXT NOT NULL,seq INTEGER NOT NULL,
      event_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(room,seq),UNIQUE(room,event_id));`);
  const votes = createVoteStore(db);
  const journal = createReplicationJournal(db);
  journal.bootstrap(room);
  const pcRoom = createPcRoom({db,journal,deviceId:id,
    askVote:(target,_room,body)=>request(id,target,'vote',body),
    storeReplica:(target,_room,entry)=>request(id,target,'replicate',entry),
    sendCommit:(target,_room,commit)=>request(id,target,'replicate',{commit})
  });
  pcRoom.membership.bootstrap(room,0,['a','b','site']);
  const link = {room:id+'-local',server_room:room,device:id,device_key:keys[id]};
  const direct = createDirect({db,local:directory,testing:true,ownerLink:()=>null,mesh:{
    link:requested=>requested===room?link:null,
    vote:(target,who,body)=>pcRoom.receiveVote(target,who,body),
    replicate(target,who,body) {
      return body.commit?pcRoom.receiveCommit(target,who,body.commit):pcRoom.receiveReplica(target,who,body);
    }
  }});
  direct.setRoster(room,roster);
  return {
    id,db,votes,direct,pcRoom,journal,
    async close() {try{await direct.close();}finally{db.close();}}
  };
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'pc-tls-vote-'));
  const pcs = [];
  try {
    const listeners = {};
    const a = openPc(path.join(temp,'a'),'a',request);
    pcs.push(a);
    const b = openPc(path.join(temp,'b'),'b',request);
    pcs.push(b);
    const aListener = await a.direct.ensureListener(), bListener = await b.direct.ensureListener();
    Object.assign(listeners,{a:aListener,b:bListener});
    let connected = true;
    let siteAttempts = 0;
    const route = resource=>'/shared-direct/v1/rooms/'+room+'/'+resource;
    function request(from,to,resource,body) {
      if (to==='site') {siteAttempts++;throw Error('Fixture Site is offline');}
      if (!connected) throw Error('Fixture PCs are partitioned');
      const {candidates,fingerprint} = listeners[to];
      return pinnedJson(candidates[0].origin,fingerprint,route(resource),{method:'POST',key:keys[from],body});
    }
    const ballot = {term:1,candidateId:'a',last:base,prefix:base};
    await assert.rejects(pinnedJson(bListener.candidates[0].origin,'f'.repeat(64),route('vote'),
      {method:'POST',key:keys.a,body:ballot}),{code:'SHARED_TLS_PIN_MISMATCH'});
    await assert.rejects(request('a','b','vote',{...ballot,candidateId:'b'}),{status:403});
    assert.deepEqual(b.votes.read(room),{term:0,candidate:null});

    assert.deepEqual(await a.pcRoom.elect(room),{term:1,granted:['a','b']});
    const message = (n,text)=>({kind:'message',eventId:'msg-'+n,requestId:'request-'+n,
      deviceId:'a',authorId:'person-a',displayName:'A',createdAt:'2026-12-01T00:00:00Z',text});
    const first = await a.pcRoom.propose(room,1,message(1,'first'));
    assert.equal(first.seq,1);
    assert.equal((await a.pcRoom.propose(room,1,message(1,'first'))).seq,1);
    await assert.rejects(a.pcRoom.propose(room,1,message(1,'different body')),{code:'request_conflict'});
    assert.equal(a.journal.getHead(room).seq,1);
    assert.deepEqual(b.journal.getHead(room),a.journal.getHead(room));
    assert.equal(siteAttempts,2);

    const second = message(2,'second');
    connected = false;
    await assert.rejects(a.pcRoom.propose(room,1,second),{code:'pc_quorum_pending'});
    assert.equal(a.journal.pending(room).seq,2);
    assert.equal(a.journal.getHead(room).seq,1);
    assert.equal(b.journal.getHead(room).seq,1);
    b.votes.observeTerm(room,2);
    connected = true;
    // The uncommitted entry survives locally and can be presented again.
    await assert.rejects(a.pcRoom.propose(room,1,second),{code:'pc_quorum_pending'});
    assert.equal(b.votes.read(room).term,2);
    assert.equal(a.journal.getHead(room).seq,1);
    assert.equal(b.journal.getHead(room).seq,1);
    console.log('Passed: two PC TLS vote and replication with Site offline, minority block, stale leader rejection, pin and sender binding.');
  } finally {
    await Promise.all(pcs.map(pc=>pc.close()));
    removeTempRoot(temp);
  }
}

main().catch(error=>{console.error(error);process.exitCode=1;});

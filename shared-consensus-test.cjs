'use strict';

const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createClient}=require('./shared-sync.cjs');
const {createSharedConsensus}=require('./shared-consensus.cjs');
const {createReplicationJournal}=require('./shared-replication.cjs');

function sqliteSite(db) {
  function prepare(sql,values=[]) {
    const stmt=db.prepare(sql);
    return {bind:(...args)=>prepare(sql,args),run:()=>({meta:stmt.run(...values)}),
      first:()=>stmt.get(...values),all:()=>({results:stmt.all(...values)})};
  }
  return {prepare,batch(statements) {
    db.exec('BEGIN');
    try {
      const result=statements.map(statement=>statement.run());
      db.exec('COMMIT');
      return Promise.resolve(result);
    } catch (error) {db.exec('ROLLBACK');return Promise.reject(error);}
  }};
}

async function main() {
  const {handleSharedRoom}=await import('./remote-site/shared-room.mjs');
  const siteDb=new DatabaseSync(':memory:');
  const adapter=sqliteSite(siteDb);
  const nodes=[];
  const dateNow=Date.now;
  let now=dateNow();
  Date.now=()=>now;
  try {
    const ownerPassword='test-shared-mesh-owner';
    const client=createClient('https://mesh.fixture.invalid',(url,options)=>
      handleSharedRoom(new Request(url,options),adapter,options.headers.Authorization==='Bearer '+ownerPassword));
    const primary=await client.create(ownerPassword,{name:'Mesh fixture',displayName:'A',deviceName:'PC A'});
    const room=primary.roomId;
    async function join(name) {
      const invite=await client.invite(room,primary.deviceKey,60);
      return client.join(room,{inviteToken:invite.inviteToken,displayName:name,deviceName:'PC '+name});
    }
    function makeNode(info,name,suffix) {
      const db=new DatabaseSync(':memory:');
      db.exec(`CREATE TABLE shared_room_events(room TEXT,seq INTEGER,event_id TEXT,payload TEXT,
        PRIMARY KEY(room,seq),UNIQUE(room,event_id));
        CREATE TABLE shared_room_cursors(room TEXT PRIMARY KEY,cursor INTEGER);
        CREATE TABLE revoked(participant TEXT PRIMARY KEY);`);
      const journal=createReplicationJournal(db,{applyControl(_room,event) {
        if(event.kind==='revoke')db.prepare('INSERT OR IGNORE INTO revoked VALUES(?)').run(event.participantId);
      }});
      const addresses={fingerprint:String(suffix).repeat(64),candidates:[{kind:'lan',origin:'https://192.168.9.'+suffix}]};
      const cons=createSharedConsensus({journal,client,room,key:info.deviceKey,deviceId:info.deviceId,
        readPeerEntries:async (state,after)=>state.peers.flatMap(peer=>{
          const source=nodes.find(node=>node.info.deviceId===peer.deviceId);
          if(!source||source.info.deviceId===info.deviceId)return [];
          const staged=source.journal.pending(room);
          return [...source.journal.read(room,after),...(staged&&staged.seq>after?[staged]:[])].map(entry=>({entry}));
        })});
      const node={db,journal,info,cons,addresses,name};
      nodes.push(node);
      return node;
    }
    const a=makeNode(primary,'A',1), b=makeNode(await join('B'),'B',2), c=makeNode(await join('C'),'C',3);
    const message=(node,n)=>({kind:'message',eventId:'msg-'+n,deviceId:node.info.deviceId,
      authorId:node.info.participantId,requestId:'request-'+n,text:'Message '+n,
      displayName:node.name,createdAt:new Date(now).toISOString()});
    const first=await a.cons.elect(a.addresses,{activate:true});
    assert.equal(first.leader.deviceId,a.info.deviceId);
    const solo=await a.cons.propose(message(a,1));
    assert.equal(solo.seq,1);
    assert.equal((await client.backup(room,a.info.deviceKey,0)).items.length,1);
    await b.cons.elect(b.addresses);
    assert.equal(b.journal.getHead(room).seq,1);
    await a.cons.pruneBackup();
    assert.deepEqual((await client.backup(room,a.info.deviceKey,0)).items,[]);
    await c.cons.elect(c.addresses);
    const steady=message(a,2);
    await assert.rejects(a.cons.propose(steady),{status:409});
    const staged=a.journal.pending(room);
    await b.cons.acknowledgeFromLeader({entry:staged},a.info.deviceId);
    await c.cons.acknowledgeFromLeader({entry:staged},a.info.deviceId);
    assert.equal((await a.cons.propose(steady)).seq,2);
    assert.equal((await a.cons.propose(steady)).seq,2);
    assert.deepEqual((await client.backup(room,a.info.deviceKey,0)).items,[]);
    now+=26000;
    const next=await b.cons.elect(b.addresses);
    assert.equal(next.leader.deviceId,b.info.deviceId);
    assert.ok(next.epoch>first.epoch);
    assert.equal(b.journal.getHead(room).seq,2);
    await assert.rejects(a.cons.propose(message(a,3)),{status:409,code:'stale_epoch'});
    await c.cons.elect(c.addresses);
    const revoke={kind:'revoke',eventId:'control-3',participantId:a.info.participantId};
    await assert.rejects(b.cons.propose(revoke),{status:409});
    await c.cons.acknowledgeFromLeader({entry:b.journal.pending(room)},b.info.deviceId);
    assert.equal((await b.cons.propose(revoke)).seq,3);
    await c.cons.refresh();
    assert.ok(c.db.prepare('SELECT 1 FROM revoked WHERE participant=?').get(a.info.participantId));
    assert.equal(b.journal.getHead(room).hash,c.journal.getHead(room).hash);
    console.log('Passed: three-journal election, quorum fencing, stale leader rejection, committed-prefix recovery, solo backup and pruning, and replicated revocation record.');
  } finally {
    Date.now=dateNow;
    for(const node of nodes)node.db.close();
    siteDb.close();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});

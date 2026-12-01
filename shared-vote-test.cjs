'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {createVoteStore,hasVoteQuorum}=require('./shared-vote.cjs');

const folder=fs.mkdtempSync(path.join(os.tmpdir(),'shared-vote-'));
const file=path.join(folder,'votes.db');
const configuration={current:['a','b','site']};
const point={term:1,seq:3,hash:'1'.repeat(64)};
const local={self:'site',configuration,committed:point,tail:point};
const first={term:2,candidateId:'a',last:point,prefix:point};
let db;
try {
  db=new DatabaseSync(file);
  let votes=createVoteStore(db);
  assert.deepEqual(votes.requestVote('room',local,first),{term:2,granted:true});
  db.close();
  db=new DatabaseSync(file);
  votes=createVoteStore(db);
  assert.deepEqual(votes.requestVote('room',local,{...first,candidateId:'b'}),{term:2,granted:false});
  assert.deepEqual(votes.requestVote('room',local,first),{term:2,granted:true});
  const next={...first,term:3,candidateId:'b'};
  const conflict={...point,hash:'2'.repeat(64)};
  assert.deepEqual(votes.requestVote('room',local,{...next,prefix:conflict}),{term:3,granted:false});
  assert.deepEqual(votes.requestVote('room',local,first),{term:3,granted:false});
  assert.deepEqual(votes.requestVote('room',local,next),{term:3,granted:true});
  assert.deepEqual(votes.requestVote('another-room',local,first),{term:2,granted:true});
  assert.equal(hasVoteQuorum(configuration,['a','b']),true);
  assert.equal(hasVoteQuorum(configuration,['site','site']),false);
  const joint={current:['a','b','c'],next:['c','d','e']};
  assert.equal(hasVoteQuorum(joint,['a','b','d']),false);
  assert.equal(hasVoteQuorum(joint,['a','c','d']),true);
  console.log('Passed: persistent votes, stale terms, committed prefix, room isolation and joint quorums.');
} finally {
  db?.close();
  for (const name of fs.readdirSync(folder)) fs.unlinkSync(path.join(folder,name));
  fs.rmdirSync(folder);
}

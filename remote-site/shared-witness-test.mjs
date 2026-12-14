import { createRequire } from 'node:module';
const { removeTempRoot } = createRequire(import.meta.url)('../temp-cleanup.cjs');
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {castWitnessVote,readWitnessVote} from './shared-witness.mjs';

function siteDb(db){
  const prepare=(sql,args=[])=>({
    sql,args,
    bind:(...values)=>prepare(sql,values),
    run:()=>({meta:db.prepare(sql).run(...args)}),
    first:()=>db.prepare(sql).get(...args),
    all:()=>({results:db.prepare(sql).all(...args)})
  });
  return {prepare,async batch(statements){
    db.exec('BEGIN IMMEDIATE');
    try{
      const results=statements.map(statement=>{
        if(/^\s*SELECT\b/i.test(statement.sql))return {results:db.prepare(statement.sql).all(...statement.args)};
        return {meta:db.prepare(statement.sql).run(...statement.args)};
      });
      db.exec('COMMIT');
      return results;
    }catch(error){db.exec('ROLLBACK');throw error;}
  }};
}

const directory=mkdtempSync(join(tmpdir(),'shared-witness-'));
const file=join(directory,'site.db');
const point={term:1,seq:4,hash:'1'.repeat(64)};
const vote=(candidateId,term=2,overrides={})=>({room:'room-a',candidateId,term,
  configurationHash:'a'.repeat(64),voters:['pc-a','pc-b','site'],last:point,committed:point,...overrides});
let db=new DatabaseSync(file);
let store=siteDb(db);
try{
  const first=await castWitnessVote(store,vote('pc-a'));
  assert.deepEqual(first,{term:2,granted:true});
  assert.deepEqual(await castWitnessVote(store,vote('pc-a')),{term:2,granted:true,retry:true},
    'an exact retry returns the same durable vote');
  assert.equal((await castWitnessVote(store,vote('pc-a',2,{last:{...point,seq:5}}))).granted,false,
    'same candidate cannot reuse its term vote for a changed log');

  const competing=await castWitnessVote(store,vote('pc-b'));
  assert.deepEqual(competing,{term:2,granted:false,reason:'term_already_voted'});
  assert.equal((await castWitnessVote(store,vote('pc-b',3,{last:{...point,seq:3}}))).granted,false,
    'candidate behind the committed point is rejected');
  const saved=await readWitnessVote(store,'room-a',2);
  assert.equal(saved.term,2);
  assert.equal(saved.vote.candidate,'pc-a');
  assert.match(saved.vote.requestHash,/^[a-f0-9]{64}$/);
  assert.equal((await readWitnessVote(store,'room-a',3)).term,2,
    'a stale-log request cannot advance the witness term');
}finally{
  db.close();
}

db=new DatabaseSync(file);
store=siteDb(db);
try{
  assert.deepEqual(await castWitnessVote(store,vote('pc-a')),
    {term:2,granted:true,retry:true},'term and vote survive a Site restart');
  const concurrent=await Promise.all([
    castWitnessVote(store,vote('pc-a',4)),
    castWitnessVote(store,vote('pc-b',4))
  ]);
  assert.equal(concurrent.filter(result=>result.granted).length,1,
    'two competing requests in one term cannot both receive a vote');
  const winner=concurrent.find(result=>result.granted);
  const loserId=concurrent[0].granted?'pc-b':'pc-a';
  const winnerId=concurrent[0].granted?'pc-a':'pc-b';
  const retried=await castWitnessVote(store,vote(winnerId,4));
  assert.equal(retried.term,winner.term);
  assert.equal(retried.granted,true);
  assert.equal(retried.retry,true,'the winning candidate can retry without changing the vote');
  assert.equal((await castWitnessVote(store,vote(loserId,4))).granted,false);
  assert.equal((await castWitnessVote(store,vote('pc-c',5))).granted,false,
    'a device outside the supplied voter configuration cannot receive the witness vote');
  assert.deepEqual(await castWitnessVote(store,vote('pc-a',2,{room:'room-b'})),
    {term:2,granted:true},'votes are scoped to a room');
  console.log('Passed: durable Site witness votes, exact retry idempotency, same-term exclusion, stale term and log rejection, and room isolation.');
}finally{
  db.close();
  removeTempRoot(directory);
}

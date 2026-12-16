'use strict';
// Follow-up & ping-pong limit test (#8236):
// 1. Multi-agent collaboration beyond the old 12-limit (up to FOLLOWUP_LIMIT=24) succeeds.
// 2. Same-pair back-and-forth >= PINGPONG_PAIR_LIMIT=6 is blocked cleanly while a 3rd agent can still be called.
// 3. When target already has a queued/working delivery (e.g. handoff verification), no contradictory notice is stored.
// 4. progress: messages do not consume follow-up quota.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE rooms(id TEXT PRIMARY KEY);
  CREATE TABLE members(id TEXT PRIMARY KEY, room TEXT NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL, paused INTEGER DEFAULT 0);
  CREATE TABLE cli_sessions(member TEXT PRIMARY KEY, project TEXT, provider TEXT);
  CREATE TABLE messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, author TEXT NOT NULL, recipient TEXT, request TEXT NOT NULL, body TEXT NOT NULL, relay_root INTEGER, retracted INTEGER DEFAULT 0, created TEXT);
  CREATE TABLE deliveries(seq INTEGER NOT NULL, member TEXT NOT NULL, state TEXT NOT NULL, priority INTEGER, PRIMARY KEY(seq, member));
  INSERT INTO rooms VALUES ('r1');
  INSERT INTO members VALUES
    ('human:r1','r1','나','human',0),
    ('a1','r1','에이전트A','approved',0),
    ('a2','r1','에이전트B','approved',0),
    ('a3','r1','에이전트C','approved',0);
  INSERT INTO cli_sessions VALUES ('a1','/p','claude'),('a2','/p','codex'),('a3','/p','agy');
  INSERT INTO messages(seq,room,author,recipient,request,body,relay_root,retracted,created)
    VALUES (1,'r1','human:r1',NULL,'user:1','root',NULL,0,'2026-12-16T00:00:00Z');
`);

const source = fs.readFileSync(path.join(__dirname, 'hub.cjs'), 'utf8');
const start = source.indexOf('const FOLLOWUP_LIMIT=');
const end = source.indexOf('const sessionMirrorState=', start);
assert.ok(start >= 0 && end > start, 'could not locate routeAgentReply block');

const sql = m => (q, ...a) => db.prepare(q)[m](...a);
const run = sql('run'), one = sql('get'), all = sql('all');
let seqCounter = 10;
const storeMessage = (room, author, body, relayRoot, recipient = null, req = 'msg:' + (++seqCounter)) => {
  const info = run(
    'INSERT INTO messages(room,author,recipient,request,body,relay_root,retracted,created) VALUES(?,?,?,?,?,?,0,?)',
    room, author, recipient, req, body, relayRoot, new Date().toISOString()
  );
  return Number(info.lastInsertRowid);
};
const queueForRoom = (room, author, seq, recipient) => {
  run("INSERT OR IGNORE INTO deliveries(seq,member,state,priority) VALUES(?,?,'queued',1)", seq, recipient);
};

const ctx = vm.createContext({ db, one, all, run, storeMessage, queueForRoom });
vm.runInContext(source.slice(start, end), ctx);

// 1. Progress messages do not consume limit, and >12 total cross-agent followups succeed
for (let i = 0; i < 4; i++) {
  const ps = storeMessage('r1', 'a1', 'progress', 1, null, 'progress:' + i);
  run("INSERT INTO deliveries VALUES (?,'a2','answered',1)", ps);
}
// 1. Progress messages do not consume limit, and >12 total cross-agent followups succeed (rotating a1->a2->a3->a1)
const ring = ['a1', 'a2', 'a3'];
for (let i = 0; i < 14; i++) {
  const sender = ring[i % 3];
  const target = ring[(i + 1) % 3];
  const s = storeMessage('r1', sender, 'hop ' + i, 1, null, 'hop:' + i);
  const routed = ctx.routeAgentReply('r1', sender, s, null, new Set([target]), 1, true);
  assert.ok(routed.has(target), 'hop ' + i + ' past 12 must still route');
  run("UPDATE deliveries SET state='answered' WHERE seq=? AND member=?", s, target);
}

// 2. Pair ping-pong limit (6) blocks a1<->a2 once pair reaches 6 hops, while a1->a3 still works
for (let i = 0; i < 1; i++) {
  const sender = i % 2 === 0 ? 'a1' : 'a2';
  const target = i % 2 === 0 ? 'a2' : 'a1';
  const s = storeMessage('r1', sender, 'pp ' + i, 1, null, 'pp:' + i);
  const routed = ctx.routeAgentReply('r1', sender, s, null, new Set([target]), 1, true);
  assert.ok(routed.has(target), 'pair hop ' + i + ' within limit 6');
  run("UPDATE deliveries SET state='answered' WHERE seq=? AND member=?", s, target);
}
const blockedSeq = storeMessage('r1', 'a1', 'pp 7', 1, null, 'pp:7');
const blocked = ctx.routeAgentReply('r1', 'a1', blockedSeq, null, new Set(['a2', 'a3']), 1, true);
assert.equal(blocked.has('a2'), false, 'a2 must be blocked after 6 pair hops');
assert.equal(blocked.has('a3'), true, 'a3 must still be routed');
const notices1 = all("SELECT body FROM messages WHERE author='system:followup:r1'");
assert.equal(notices1.length, 1);
assert.match(notices1[0].body, /연속 왕복 한도\(6회\).*에이전트B/);

// 3. No contradictory notice when target already has a queued handoff/verification run
const verifySeq = storeMessage('r1', 'system:r1', '작업 #1 위임 요청: [검증 요청]', null, 'a2', 'verify:1');
run("INSERT INTO deliveries VALUES (?,'a2','queued',1)", verifySeq);
const dupSeq = storeMessage('r1', 'a1', 'pp 8', 1, null, 'pp:8');
const blocked2 = ctx.routeAgentReply('r1', 'a1', dupSeq, null, new Set(['a2']), 1, true);
assert.equal(blocked2.has('a2'), false);
const notices2 = all("SELECT body FROM messages WHERE author='system:followup:r1'");
assert.equal(notices2.length, 1, 'must not emit contradictory notice when target is already queued');

console.log('Passed: followup limit (24 total, 6 pair ping-pong, progress exclusion, active-delivery notice suppression).');

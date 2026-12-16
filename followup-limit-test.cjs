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
    VALUES
      (1,'r1','human:r1',NULL,'user:1','root-ring',NULL,0,'2026-12-16T00:00:00Z'),
      (2,'r1','human:r1',NULL,'user:2','root-pingpong',NULL,0,'2026-12-16T00:01:00Z');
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

// 1. Progress messages do not consume limit, and 3-agent circular collaboration (A->B->C->A) succeeds up to 24 hops and blocks on the 25th
for (let i = 0; i < 4; i++) {
  const ps = storeMessage('r1', 'a1', 'progress', 1, null, 'progress:' + i);
  run("INSERT INTO deliveries VALUES (?,'a2','answered',1)", ps);
}
const ring = ['a1', 'a2', 'a3'];
for (let i = 0; i < 24; i++) {
  const sender = ring[i % 3];
  const target = ring[(i + 1) % 3];
  const s = storeMessage('r1', sender, 'hop ' + (i + 1), 1, null, 'hop:' + i);
  const routed = ctx.routeAgentReply('r1', sender, s, null, new Set([target]), 1, true);
  assert.ok(routed.has(target), '3-agent circular hop ' + (i + 1) + ' (up to 24) must route');
  run("UPDATE deliveries SET state='answered' WHERE seq=? AND member=?", s, target);
}
const hop25 = storeMessage('r1', 'a1', 'hop 25', 1, null, 'hop:25');
const blocked25 = ctx.routeAgentReply('r1', 'a1', hop25, null, new Set(['a2']), 1, true);
assert.equal(blocked25.has('a2'), false, '25th follow-up must be blocked by FOLLOWUP_LIMIT=24');
const ringNotices = all("SELECT body FROM messages WHERE author='system:followup:r1' AND relay_root=1");
assert.equal(ringNotices.length, 1);
assert.match(ringNotices[0].body, /후속 호출 한도\(24회\).*에이전트B/);

// 2. Consecutive same-pair ping-pong allows 6 hops and blocks the 7th, while a 3rd agent can still be called
for (let i = 0; i < 6; i++) {
  const sender = i % 2 === 0 ? 'a1' : 'a2';
  const target = i % 2 === 0 ? 'a2' : 'a1';
  const s = storeMessage('r1', sender, 'pp ' + (i + 1), 2, null, 'pp:' + i);
  const routed = ctx.routeAgentReply('r1', sender, s, null, new Set([target]), 2, true);
  assert.ok(routed.has(target), 'consecutive pair hop ' + (i + 1) + ' within limit 6 must route');
  run("UPDATE deliveries SET state='answered' WHERE seq=? AND member=?", s, target);
}
const blockedSeq = storeMessage('r1', 'a1', 'pp 7', 2, null, 'pp:7');
const blocked = ctx.routeAgentReply('r1', 'a1', blockedSeq, null, new Set(['a2', 'a3']), 2, true);
assert.equal(blocked.has('a2'), false, '7th consecutive same-pair call must be blocked');
assert.equal(blocked.has('a3'), true, '3rd agent must still be routed when pair is blocked');
const notices1 = all("SELECT body FROM messages WHERE author='system:followup:r1' AND relay_root=2");
assert.equal(notices1.length, 1);
assert.match(notices1[0].body, /연속 왕복 한도\(6회\).*에이전트B/);

// 3. No contradictory notice when target already has a queued handoff/verification run (and pair remains blocked while a3 has not answered yet)
const verifySeq = storeMessage('r1', 'system:r1', '작업 #1 위임 요청: [검증 요청]', null, 'a2', 'verify:1');
run("INSERT INTO deliveries VALUES (?,'a2','queued',1)", verifySeq);
const dupSeq = storeMessage('r1', 'a1', 'pp 8', 2, null, 'pp:8');
const blocked2 = ctx.routeAgentReply('r1', 'a1', dupSeq, null, new Set(['a2']), 2, true);
assert.equal(blocked2.has('a2'), false, 'pair must remain blocked before 3rd agent actually participates');
const notices2 = all("SELECT body FROM messages WHERE author='system:followup:r1' AND relay_root=2");
assert.equal(notices2.length, 1, 'must not emit contradictory notice when target is already queued');

// 4. Once 3rd agent (a3) actually answers/participates, consecutive pair streak resets and a1->a2 is allowed again
run("UPDATE deliveries SET state='answered' WHERE seq=? AND member='a3'", blockedSeq);
const cReply = storeMessage('r1', 'a3', 'c joins', 2, null, 'c:reply');
const routedC = ctx.routeAgentReply('r1', 'a3', cReply, null, new Set(['a1']), 2, true);
assert.ok(routedC.has('a1'), 'a3->a1 must route');
run("UPDATE deliveries SET state='answered' WHERE seq=? AND member='a1'", cReply);
const afterReset = storeMessage('r1', 'a1', 'a1->a2 after c', 2, null, 'pp:reset');
const routedAfterReset = ctx.routeAgentReply('r1', 'a1', afterReset, null, new Set(['a2']), 2, true);
assert.ok(routedAfterReset.has('a2'), 'a1->a2 must route again after 3rd agent broke consecutive streak');

console.log('Passed: followup limit (3-agent ring 24 allowed/25 blocked, consecutive pair 6 allowed/7 blocked & reset, progress exclusion, active-delivery notice suppression).');

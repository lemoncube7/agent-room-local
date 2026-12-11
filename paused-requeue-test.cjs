'use strict';
// 모든 에이전트가 멈춘 동안 보낸 사용자 메시지는, 에이전트를 다시 켜면 그 에이전트의 일거리로 돌아오는지 본다.
// 다른 에이전트가 이미 맡은 메시지, 철회된 메시지, 24시간 지난 메시지, 다른 사람에게 보낸 비공개 메시지는 빼고,
// 두 번째로 켠 에이전트에게 같은 메시지가 또 가지 않는지도 본다. hub.cjs의 실제 SQL을 꺼내 실행한다.
// 실행: node paused-requeue-test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');

const hub = fs.readFileSync(path.join(__dirname, 'hub.cjs'), 'utf8');
const body = hub.match(/function requeueMissedWhilePaused\(participant,room\)\{([\s\S]*?)\n\}/)?.[1];
assert.ok(body, 'requeueMissedWhilePaused not found in hub.cjs');
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE messages(seq INTEGER PRIMARY KEY, room TEXT, author TEXT, recipient TEXT, retracted INTEGER DEFAULT 0, created TEXT);
  CREATE TABLE deliveries(seq INTEGER, member TEXT, state TEXT, priority INTEGER);`);
const all = (sql, ...a) => db.prepare(sql).all(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);
let dispatched = 0;
const fn0 = new Function('all', 'run', 'dispatchQueuedTurns', 'supervise', 'participant', 'room', body);
let supervisor = null;
const supervise = {supervisor: () => supervisor, isSupervisor: (room, id) => id === supervisor};
const fn = (all, run, dispatch, participant, room) => fn0(all, run, dispatch, supervise, participant, room);
const now = new Date().toISOString(), old = new Date(Date.now() - 2 * 86400000).toISOString();
const msg = (seq, author, extra = {}) => run('INSERT INTO messages VALUES(?,?,?,?,?,?)', seq, extra.room || 'r', author, extra.to || null, extra.retracted || 0, extra.created || now);
const del = (seq, member, state) => run('INSERT INTO deliveries VALUES(?,?,?,NULL)', seq, member, state);
msg(1, 'human:r'); del(1, 'A', 'context_only'); del(1, 'B', 'context_only');                 // sent while both paused
msg(2, 'human:r'); del(2, 'A', 'context_only'); del(2, 'C', 'answered');                     // C answered it
msg(3, 'human:r', {retracted: 1}); del(3, 'A', 'context_only');                              // retracted
msg(4, 'human:r', {created: old}); del(4, 'A', 'context_only');                              // too old
msg(5, 'human:r', {to: 'B'}); del(5, 'A', 'context_only');                                   // private to B
msg(6, 'agent-x'); del(6, 'A', 'context_only');                                              // not from the user
msg(7, 'human:r'); del(7, 'A', 'context_only'); del(7, 'B', 'context_only');                 // second missed message
const queuedA = fn(all, run, () => dispatched++, 'A', 'r');
assert.equal(queuedA, 2);
assert.deepEqual(all("SELECT seq FROM deliveries WHERE member='A' AND state='queued' ORDER BY seq").map(r => r.seq), [1, 7]);
assert.equal(dispatched, 1);
assert.equal(fn(all, run, () => dispatched++, 'B', 'r'), 0, 'resuming a second agent must not queue the same messages again');
// In a supervised room only the supervisor picks up missed messages.
msg(8, 'human:r'); del(8, 'W', 'context_only'); del(8, 'S', 'context_only');
supervisor = 'S';
assert.equal(fn(all, run, () => dispatched++, 'W', 'r'), 0, 'a worker does not take missed messages in a supervised room');
assert.equal(fn(all, run, () => dispatched++, 'S', 'r'), 1, 'the supervisor does');
console.log('Passed: user messages sent while every agent was paused become turns on resume (once, recent, public or addressed only).');

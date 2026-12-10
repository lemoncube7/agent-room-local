'use strict';
// 에이전트에게 자동으로 가는 방 맥락에서, 최종 답변이 이미 올라온 턴의 중간 보고는 빠지고(본 것으로 처리),
// 아직 답하는 중인 턴의 중간 보고와 일반 메시지는 남는지 본다. hub.cjs의 실제 SQL을 꺼내 실행한다.
// 실행: node interim-context-test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');

const hub = fs.readFileSync(path.join(__dirname, 'hub.cjs'), 'utf8');
const sql = hub.match(/run\(`(UPDATE deliveries SET state='context_seen' WHERE member=\? AND state='context_only' AND EXISTS \([\s\S]*?\)\))`/)?.[1];
assert.ok(sql, 'interim cleanup SQL not found in hub.cjs');
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE messages(seq INTEGER PRIMARY KEY, room TEXT, author TEXT, request TEXT, body TEXT, retracted INTEGER DEFAULT 0);
  CREATE TABLE deliveries(seq INTEGER, member TEXT, state TEXT);`);
const add = (seq, author, request) => {
  db.prepare('INSERT INTO messages(seq,room,author,request,body) VALUES(?,?,?,?,?)').run(seq, 'r', author, request, 'x');
  db.prepare("INSERT INTO deliveries VALUES(?,?,'context_only')").run(seq, 'me');
};
add(1, 'claude', 'interim:job1:0');   // finished turn
add(2, 'claude', 'interim:job1:1');   // finished turn
add(3, 'claude', 'reply:job1');       // its final answer
add(4, 'haiku', 'interim:job2:0');    // haiku still answering
add(5, 'human:r', 'm5');              // user message
add(6, 'claude', 'interim:job3:0');   // claude's next turn, still running
add(7, 'haiku', 'receipt:job2');      // a receipt is not a final answer
db.prepare(sql).run('me', 'r');
const left = db.prepare("SELECT seq FROM deliveries WHERE state='context_only' ORDER BY seq").all().map(r => r.seq);
assert.deepEqual(left, [3, 4, 5, 6, 7]);
console.log('Passed: interim lines of finished turns leave the agent context; running turns, finals and user messages stay.');

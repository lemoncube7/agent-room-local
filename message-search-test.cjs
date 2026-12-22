'use strict';
// 방 글 전문 검색(search_messages) 시험: 색인·트리거·되채우기, 볼 수 있는 글만, 한도·쪽 넘기기, 도구 등록 연결.
// 실행: node message-search-test.cjs  (임시 폴더의 DB만 쓴다. 운영 DB는 건드리지 않는다.)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initDb, searchMessages, ensureMessageSearch, SEARCH_TOOL_DESCRIPTION } = require('./db.cjs');

const results = [];
function check(name, fn) {
  try { fn(); results.push([name, true]); } catch (error) { results.push([name, false, error.message]); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'message-search-'));
const store = initDb(dir);
const { db } = store;
let n = 0;
const add = (room, author, body, extra = {}) => {
  n += 1;
  const r = db.prepare('INSERT INTO messages(room,author,request,body,created,recipient,retracted) VALUES(?,?,?,?,?,?,?)')
    .run(room, author, extra.request ?? 'req-' + n, body, '2026-01-01T00:00:0' + (n % 10) + 'Z', extra.recipient ?? null, extra.retracted ?? 0);
  return Number(r.lastInsertRowid);
};
db.prepare('INSERT INTO rooms(id,name) VALUES(?,?)').run('R1', '방1');
db.prepare('INSERT INTO rooms(id,name) VALUES(?,?)').run('R2', '방2');
for (const [id, room, name] of [['a', 'R1', '가'], ['b', 'R1', '나'], ['c', 'R1', '다'], ['x', 'R2', '타방']]) {
  db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,?,'approved')").run(id, room, name);
}
const open1 = add('R1', 'a', '배포 파일은 release-notes-v7.md 입니다');
const whisper = add('R1', 'a', '귓속말 비밀열쇠 alpha-token', { recipient: 'b' });
const retracted = add('R1', 'a', '철회된 글 alpha-token', { retracted: 1 });
const interim = add('R1', 'a', '중간보고 alpha-token', { request: 'interim:1' });
const other = add('R2', 'x', '다른 방 alpha-token');
const ko = add('R1', 'b', 'FTS 색인 검색 테스트 Alpha-Token');
const search = (participant, query, extra = {}) => searchMessages({ db, room: 'R1', participant, query, ...extra });
const seqs = r => r.results.map(x => x.seq);

check('열린 글은 낱말로 찾고 발췌와 작성자를 준다', () => {
  const r = search('c', 'release-notes');
  assert.equal(r.ok, true);
  assert.deepEqual(seqs(r), [open1]);
  assert.match(r.results[0].snippet, /release-notes-v7/);
  assert.equal(r.results[0].author, '가');
});
check('대소문자를 가리지 않는다', () => assert.deepEqual(seqs(search('c', 'ALPHA-token')), [ko]));
check('귓속말은 받는 사람·보낸 사람만 본다, 제3자는 못 본다', () => {
  assert.ok(seqs(search('b', 'alpha-token')).includes(whisper));
  assert.ok(seqs(search('a', 'alpha-token')).includes(whisper));
  assert.ok(!seqs(search('c', 'alpha-token')).includes(whisper));
});
check('철회된 글·중간보고·다른 방 글은 나오지 않는다', () => {
  const s = seqs(search('a', 'alpha-token'));
  for (const x of [retracted, interim, other]) assert.ok(!s.includes(x), 'seq ' + x);
});
check('3자 미만은 부분 일치(LIKE)로 찾는다', () => assert.deepEqual(seqs(search('c', '색인')), [ko]));
check('LIKE 특수문자는 글자 그대로 찾는다', () => {
  add('R1', 'a', '진행률 100% 완료');
  assert.equal(search('c', '0%').count, 1);
  assert.equal(search('c', '_%').count, 0);
});
check('입력 검증: 빈 질의·200자 초과·limit·before', () => {
  assert.equal(search('c', '  ').ok, false);
  assert.equal(search('c', 'a'.repeat(201)).ok, false);
  assert.equal(search('c', 'token', { limit: 51 }).ok, false);
  assert.equal(search('c', 'token', { limit: 0 }).ok, false);
  assert.equal(search('c', 'token', { before: 0 }).ok, false);
});
check('최신순·limit·before로 다음 쪽을 이어 읽는다', () => {
  for (let i = 0; i < 5; i++) add('R1', 'a', '페이지 시험 pagemark ' + i);
  const first = search('c', 'pagemark', { limit: 2 });
  assert.equal(first.count, 2);
  assert.ok(first.results[0].seq > first.results[1].seq);
  assert.equal(first.nextBefore, first.results[1].seq);
  const next = search('c', 'pagemark', { limit: 10, before: first.nextBefore });
  assert.equal(next.count, 3);
  assert.ok(next.results.every(x => x.seq < first.nextBefore));
});
check('발췌는 약 160자로 자르고 앞뒤 생략 표시를 붙인다', () => {
  add('R1', 'a', 'x'.repeat(300) + ' needleword ' + 'y'.repeat(300));
  const r = search('c', 'needleword');
  assert.ok(r.results[0].snippet.length <= 165);
  assert.match(r.results[0].snippet, /^…/);
});
check('철회하면 색인에서 빠진다', () => {
  const s = add('R1', 'a', '곧철회될글 retractme');
  assert.equal(search('c', 'retractme').count, 1);
  db.prepare('UPDATE messages SET retracted=1 WHERE seq=?').run(s);
  assert.equal(search('c', 'retractme').count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM message_search WHERE rowid=?').get(s).c, 0);
});
check('되채우기는 되풀이해도 중복 없이 빠진 글만 넣는다', () => {
  const before = db.prepare('SELECT COUNT(*) AS c FROM message_search').get().c;
  db.exec('DELETE FROM message_search');
  assert.equal(ensureMessageSearch(db), true);
  const after = db.prepare('SELECT COUNT(*) AS c FROM message_search').get().c;
  assert.equal(after, db.prepare('SELECT COUNT(*) AS c FROM messages WHERE retracted=0').get().c);
  assert.equal(after, before);
  ensureMessageSearch(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM message_search').get().c, after);
});
check('색인 표가 없어도 LIKE로 대신 찾는다', () => {
  db.exec('DROP TABLE message_search');
  assert.deepEqual(seqs(search('c', 'release-notes')), [open1]);
});
check('도구 설명에 "원문 검색" 이유가 있고 모든 등록 자리에 연결돼 있다', () => {
  assert.match(SEARCH_TOOL_DESCRIPTION, /예전 방 글을 짐작하지 말고 원문을 검색해 확인/);
  const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
  const bridge = read('bridge.cjs'), hub = read('hub.cjs'), codex = read('managed-codex.cjs');
  assert.match(bridge, /optional\('search_messages'/);
  assert.match(bridge, /\{name:'search_messages'/);
  assert.match(bridge, /예전 방 글을 짐작하지 말고 원문을 검색해 확인/);
  assert.match(hub, /action==='search_messages'/);
  assert.match(hub, /name==='search_messages'/);
  assert.match(hub, /case 'search_messages'/);
  assert.match(hub, /TOOL:search_messages/);
  assert.match(codex, /'search_messages'/);
});

db.close();
try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
let failed = 0;
for (const [name, ok, message] of results) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '\n  ' + message));
  if (!ok) failed += 1;
}
console.log(failed ? failed + '개 실패' : '전체 통과 (' + results.length + '개)');
process.exit(failed ? 1 : 0);

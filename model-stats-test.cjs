'use strict';
// 모델별 통계는 턴마다 실제로 돈 모델·effort로 나눠 센다(#7838). 예전에는 에이전트의 "지금" 모델로 묶어서,
// 솔에서 아스트라로 바꾸면 솔 시절 기록이 아스트라 통계에 섞였다.
// 실행: node model-stats-test.cjs
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const {modelEfficiency} = require('./work-insights.cjs');

const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE turn_usage(id INTEGER PRIMARY KEY, room TEXT NOT NULL, root INTEGER, message INTEGER, strategy TEXT NOT NULL, phase TEXT NOT NULL,
  provider TEXT NOT NULL, model TEXT, input INTEGER, cached INTEGER, output INTEGER, recorded_at TEXT NOT NULL,
  member TEXT, effort TEXT, ok INTEGER, duration_ms INTEGER, code TEXT);
  CREATE TABLE work_units(seq INTEGER PRIMARY KEY, room TEXT, review TEXT);`);
const add = db.prepare("INSERT INTO turn_usage(room,root,message,strategy,phase,provider,model,input,cached,output,recorded_at,member,effort,ok,duration_ms,code) VALUES(?,?,?,'broadcast',?,?,?,100,0,10,'2026-12-15T00:00:00Z',?,?,?,?,?)");
// Same agent "a": first on sol (2 ok + 1 fail), later switched to astra (1 ok).
add.run('r', 1, 1, 'execution', 'codex', 'gpt-6.2-sol', 'a', 'high', 1, 60000, null);
add.run('r', 2, 2, 'execution', 'codex', 'gpt-6.2-sol', 'a', 'high', 1, 120000, null);
add.run('r', 3, 3, 'execution', 'codex', 'gpt-6.2-sol', 'a', 'high', 0, 30000, 'timeout');
add.run('r', 4, 4, 'execution', 'codex', 'gpt-6.3-astra', 'a', 'medium', 1, 45000, null);
add.run('r', 4, 5, 'revision', 'codex', 'gpt-6.3-astra', 'a', 'medium', 1, 15000, null);
// Old row from before the columns existed: counted as a turn, not as success or failure.
add.run('r', 6, 6, 'execution', 'codex', 'gpt-6.2-sol', null, null, null, null, null);
add.run('other', 9, 9, 'execution', 'claude', 'opus', 'b', '', 1, 1000, null);
db.prepare('INSERT INTO work_units(seq,room,review) VALUES(?,?,?)').run(4, 'r', JSON.stringify({author: 'a', history: [{pass: false}, {pass: true}]}));
db.prepare('INSERT INTO work_units(seq,room,review) VALUES(?,?,?)').run(2, 'r', JSON.stringify({author: 'a', history: [{pass: true}]}));

const list = modelEfficiency(db, 'r');
const sol = list.filter(m => m.model === 'gpt-6.2-sol');
const astra = list.find(m => m.model === 'gpt-6.3-astra');
assert.ok(!list.some(m => m.model === 'opus'), 'room filter keeps other rooms out');
const solHigh = sol.find(m => m.effort === 'high');
assert.equal(solHigh.turns, 3);
assert.equal(solHigh.passRatePct, 67, 'sol: 2 of 3 judged turns ok');
assert.equal(solHigh.failRatePct, 33);
assert.equal(solHigh.avgSeconds, 70);
assert.equal(solHigh.reviewPassPct, 100, 'unit 2 review belongs to the model the author used there (sol)');
const solOld = sol.find(m => m.effort === '');
assert.equal(solOld.turns, 1);
assert.equal(solOld.passRatePct, null, 'rows without an outcome do not count as success or failure');
assert.equal(astra.turns, 2);
assert.equal(astra.effort, 'medium');
assert.equal(astra.passRatePct, 100);
assert.equal(astra.revisions, 1, 'a revision turn is counted as rework');
assert.equal(astra.reviewPass, 1);
assert.equal(astra.reviewReject, 1, 'unit 4 review (1 reject, 1 pass) goes to astra, not sol');
assert.equal(modelEfficiency(db).length, 4, 'unscoped includes every room');
console.log('Passed: model stats split by the model and effort that ran each turn, with outcome, time, rework and cross-review pass rate.');

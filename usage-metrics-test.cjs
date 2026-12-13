'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {DatabaseSync}=require('node:sqlite');
const {createTurnUsage}=require('./codex-app-server.cjs');
const turn=createTurnUsage();
turn.update({last:{inputTokens:10,cachedInputTokens:4,outputTokens:5},total:{inputTokens:110,cachedInputTokens:44,outputTokens:55}});
const update={last:{inputTokens:20,cachedInputTokens:5,outputTokens:10},total:{inputTokens:130,cachedInputTokens:49,outputTokens:65}};
turn.update(update);
turn.update(update);
assert.deepEqual(turn.read(),{turns:1,costUsd:0,inputTokens:30,cachedInputTokens:9,outputTokens:15});
assert.equal(turn.lastInput(),20);
assert.equal(createTurnUsage().read().inputTokens,undefined);
const db=new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE rooms(id TEXT PRIMARY KEY);
  CREATE TABLE room_ranking(room TEXT, mode TEXT);
  CREATE TABLE messages(seq INTEGER PRIMARY KEY, room TEXT, author TEXT, recipient TEXT, request TEXT, relay_root INTEGER, retracted INTEGER DEFAULT 0, created TEXT);
  CREATE TABLE work_units(seq INTEGER, closed_at TEXT, review TEXT);
  CREATE TABLE reply_plans(seq INTEGER, coordinate_mode TEXT);
  INSERT INTO rooms VALUES ('room'),('other');
  INSERT INTO room_ranking VALUES ('room','ranking');
  INSERT INTO messages VALUES
    (1,'room','human:room',NULL,'user:1',NULL,0,'2026-12-13T12:00:00Z'),
    (2,'room','human:room',NULL,'user:2',NULL,0,'2026-12-13T12:00:00Z'),
    (3,'room','system:review:room','reviewer','unit-review:1:1',NULL,0,'2026-12-13T12:01:00Z'),
    (4,'room','human:room','agent','dm:4',NULL,0,'2026-12-13T12:00:00Z'),
    (5,'other','human:other',NULL,'user:5',NULL,0,'2026-12-13T12:00:00Z'),
    (6,'room','system:room','agent','delegate:6',1,0,'2026-12-13T12:01:00Z');
  INSERT INTO work_units VALUES
    (1,'2026-12-13T12:03:00Z','{"state":"passed","history":[{"pass":false},{"pass":true}]}'),
    (2,'2026-12-13T12:01:00Z',NULL);
  INSERT INTO reply_plans VALUES (2,'discuss');
`);
const source=fs.readFileSync(require('node:path').join(__dirname,'hub.cjs'),'utf8');
const start=source.indexOf('function unitRootSeq('),end=source.indexOf('function unitKind(',start);
assert.ok(start>=0&&end>start);
const sql=method=>(query,...args)=>db.prepare(query)[method](...args);
const context=vm.createContext({db,one:sql('get'),all:sql('all'),run:sql('run'),jobCache:new Map(),isPublicUnitMsg:m=>!m.recipient&&!m.retracted,console});
vm.runInContext(source.slice(start,end),context);
const record=(room,seq,phase,provider,inputTokens,outputTokens,cachedInputTokens)=>
  context.recordTurnUsage(room,seq,phase,provider,null,{inputTokens,outputTokens,cachedInputTokens});
record('room',1,'judge','codex',10,5,4);
record('room',6,'execution','claude',100,35,50);
record('room',3,'review','codex',20,10,5);
record('room',2,'coordination','agy',0,0);
record('room',4,'execution','codex',90,10);
record('other',5,'execution','codex',900,100);
const root=context.roomUsageMetrics('room',1);
assert.equal(root.total.input,130);
assert.equal(root.total.output,50);
assert.equal(root.total.cached,59);
assert.equal(root.total.runs,3);
assert.equal(root.phases.find(p=>p.phase==='review').measured,1);
const room=context.roomUsageMetrics('room');
assert.equal(room.total.input,220);
assert.equal(room.total.runs-room.total.measured,1);
assert.equal(room.strategies.reduce((n,s)=>n+s.requests,0),2,'private requests excluded from strategy samples');
const ranking=room.strategies.find(s=>s.strategy==='ranking');
assert.equal(ranking.avgTokens,180);
assert.equal(ranking.passed,1);
assert.equal(ranking.rejected,1);
assert.ok(Math.abs(ranking.avgElapsedMs-180000)<1);
const meeting=room.strategies.find(s=>s.strategy==='discuss');
assert.equal(meeting.avgTokens,null,'missing token data is not averaged as zero');
assert.equal(meeting.fullyMeasured,0);
assert.equal(context.roomUsageMetrics('room',4).total.input,90);
assert.equal(context.roomUsageMetrics(null).total.input,1120);
db.close();
console.log('Passed: request, delegated and review accounting, isolated room totals, private scope and strategy samples.');

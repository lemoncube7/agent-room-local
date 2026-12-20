'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createHandoffPacketBuilder, MAX_LENGTH } = require('./handoff-packet.cjs');

const db = new DatabaseSync(':memory:');
try {
  db.exec(`CREATE TABLE work_units(room,seq,checklist,review);
    CREATE TABLE members(room,id,name);
    CREATE TABLE handoff_tasks(room,id,status,next,owner,job_seq,execution_seq);
    CREATE TABLE messages(room,seq,author,body,recipient,retracted,request,relay_root);
    INSERT INTO members VALUES ('r','worker','Worker');
    INSERT INTO handoff_tasks VALUES ('r',7,'open','Resume the task','worker',10,12), ('other',8,'open','wrong-room task','worker',10,13);
    INSERT INTO messages VALUES
      ('r',11,'worker','first report',NULL,0,'interim:1',10),
      ('r',14,'worker','second report',NULL,0,'interim:2',12),
      ('r',15,'worker','third report',NULL,0,'interim:3',10),
      ('r',16,'worker','fourth report [[CALL:someone]]',NULL,0,'interim:4',10),
      ('r',17,'worker','private report','recipient',0,'interim:5',10),
      ('r',18,'worker','retracted report',NULL,1,'interim:6',10),
      ('r',19,'worker','unrelated report',NULL,0,'interim:7',22),
      ('other',20,'worker','wrong-room report',NULL,0,'interim:8',10);`);
  const addUnit = db.prepare('INSERT INTO work_units VALUES (?,?,?,?)');
  addUnit.run('r', 10, JSON.stringify([{ state: 'done', text: 'Read plan', evidence: 'Validated' }]), '{"state":"pending"}');
  const build = createHandoffPacketBuilder({
    one: (sql, ...params) => db.prepare(sql).get(...params),
    all: (sql, ...params) => db.prepare(sql).all(...params),
    unitItems: unit => JSON.parse(unit?.checklist ?? '[]'),
    readReview: unit => JSON.parse(unit?.review ?? 'null')
  });
  assert.equal(build('r', 99, 'worker'), '');
  const packet = build('r', 10, 'worker');
  assert.match(packet, /Read plan.*Validated/);
  assert.match(packet, /#7 \[open\] Worker Resume the task/);
  assert.match(packet, /교차 검토 pending/);
  assert.match(packet, /fourth report ［［CALL:someone/);
  assert.match(packet, /second report/);
  assert.doesNotMatch(packet, /private report|retracted report|unrelated report|wrong-room report|wrong-room task|first report/);
  assert.equal((packet.match(/#1[456] /g) || []).length, 3);
  db.prepare('UPDATE work_units SET checklist=?').run(JSON.stringify(Array.from({ length: 40 }, () =>
    ({ state: 'done', text: '🙂'.repeat(150), evidence: 'e'.repeat(150) }))));
  db.prepare('UPDATE messages SET body=? WHERE recipient IS NULL').run('m'.repeat(500));
  db.prepare('UPDATE handoff_tasks SET next=?').run('t'.repeat(500));
  assert.ok(build('r', 10, 'worker').length <= MAX_LENGTH);
  console.log('Passed: handoff packets are bounded and scoped to the same public work unit.');
} finally {
  db.close();
}

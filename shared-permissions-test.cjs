'use strict';
const assert=require('assert/strict');
const {DatabaseSync}=require('node:sqlite');
const p=require('./shared-permissions.cjs');
const db=new DatabaseSync(':memory:');
p.ensureTables(db);
const room='r1',me='me',friend='friend',stranger='stranger',agent='agentA',other='agentB';

// 사람 메시지: 나는 항상, 허용 안 한 사람은 맥락으로만.
assert.deepEqual(p.gate(db,{room,member:agent,selfId:me,event:{authorId:me}}),{run:true});
assert.deepEqual(p.gate(db,{room,member:agent,selfId:me,event:{authorId:friend}}),{run:false,reason:'context'});
assert.deepEqual(p.gate(db,{room,member:agent,selfId:me,event:{}}),{run:false,reason:'context'},'unauthenticated author never runs');
p.setAllowed(db,room,agent,friend,true);
assert.deepEqual(p.gate(db,{room,member:agent,selfId:me,event:{authorId:friend}}),{run:true});
assert.deepEqual(p.gate(db,{room,member:other,selfId:me,event:{authorId:friend}}),{run:false,reason:'context'},'allow is per agent');
p.setAllowed(db,room,'*',stranger,true);
assert.deepEqual(p.gate(db,{room,member:other,selfId:me,event:{authorId:stranger}}),{run:true},'room-wide allow');
p.setAllowed(db,room,agent,friend,false);
assert.deepEqual(p.gate(db,{room,member:agent,selfId:me,event:{authorId:friend}}),{run:false,reason:'context'},'revoked');

// 다른 사람 에이전트 호출: 기본 ask, 승인돼야 실행, deny/allow 설정, 에이전트별이 방 기본보다 우선.
assert.deepEqual(p.gate(db,{room,member:agent,selfId:me,event:{kind:'call',authorId:friend}}),{run:false,reason:'needs_approval'});
assert.deepEqual(p.gate(db,{room,member:agent,selfId:me,event:{kind:'call',authorId:friend,approved:true}}),{run:true});
p.setCallPolicy(db,room,'*',friend,'deny');
assert.deepEqual(p.gate(db,{room,member:agent,selfId:me,event:{kind:'call',authorId:friend,approved:true}}),{run:false,reason:'denied'});
p.setCallPolicy(db,room,agent,friend,'allow');
assert.deepEqual(p.gate(db,{room,member:agent,selfId:me,event:{kind:'call',authorId:friend}}),{run:true},'per-agent policy wins');
assert.deepEqual(p.gate(db,{room,member:other,selfId:me,event:{kind:'call',authorId:friend}}),{run:false,reason:'denied'});
assert.deepEqual(p.gate(db,{room,member:agent,selfId:me,event:{kind:'call',authorId:me}}),{run:true},'own agents');
assert.throws(()=>p.setCallPolicy(db,room,agent,friend,'maybe'));
assert.equal(p.listRoom(db,room).calls.length,2);
console.log('Passed: shared-room permissions (human allow-list, per-agent/room-wide, revoke, call allow/deny/ask with approval).');

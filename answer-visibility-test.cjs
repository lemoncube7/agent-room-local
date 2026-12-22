// #10208: 사용자 질문 카드 답변(answer-question:)은 질문한 에이전트에게만 배달되도록 recipient가 붙지만 방 공개 글이라
// 원격 사이트·공유·메시 경로에도 보여야 한다. 진짜 귓속말(recipient + 다른 request)은 계속 빠져야 한다.
const assert=require('assert');
const fs=require('fs');
const path=require('path');
const {buildRelayBatch}=require('./remote-sync.cjs');

const base={room:'r1',name:'나',author:'human:r1',created:'2026-12-22T00:00:00Z'};
const messages=[
  {...base,seq:1,body:'공개 글',recipient:null,request:''},
  {...base,seq:2,body:'[질문에 대한 답변]\n질문: q\n답변: a',recipient:'agent-1',request:'answer-question:q1'},
  {...base,seq:3,body:'귓속말',recipient:'agent-1',request:'whisper:1'}
];
const {batch,body:{events}}=buildRelayBatch(messages,{});
assert.deepStrictEqual(events.map(e=>e.seq),[1,2],'원격 동기화: 공개 글과 질문 답변은 보내고 귓속말은 뺀다');
assert.strictEqual(batch.length,3,'귓속말도 처리 완료로 넘어가 다시 보내지 않는다');

// hub.cjs의 공개 경로(공유·화면 공유·메시 기록·원격 배달 기록)도 같은 기준을 쓴다.
const hub=fs.readFileSync(path.join(__dirname,'hub.cjs'),'utf8');
assert(hub.includes("(m.recipient IS NULL OR m.request LIKE 'answer-question:%') AND m.retracted=0 AND m.author NOT LIKE 'system:%'"),'공개 공유가 질문 답변을 포함한다');
assert(hub.includes("(recipient IS NULL OR request LIKE 'answer-question:%') AND retracted=0 AND request NOT LIKE 'receipt:%'"),'메시 공개 기록이 질문 답변을 포함한다');
assert(/sharedMessages=room\?current\.messages\.filter\(m=>\(!m\.recipient\|\|String\(m\.request\|\|''\)\.startsWith\('answer-question:'\)\)/.test(hub),'화면 공유가 질문 답변을 포함한다');
const sync=fs.readFileSync(path.join(__dirname,'remote-sync.cjs'),'utf8');
assert(sync.includes('&&isPublicMessage(m)&&!m.retracted&&'),'원격 배달 기록도 같은 기준');
console.log('Passed: question answers are public on remote sync, share, mesh and delivery history; whispers stay private.');

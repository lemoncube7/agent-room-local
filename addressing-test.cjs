'use strict';
// 직접 부른 에이전트만 1순위, 이름만 나온 에이전트는 0순위(#9240). @arch 03#부른-사람만-1순위
const assert = require('node:assert/strict');
const { isAddressed, addressedIds, applyAddressing, mentions } = require('./addressing.cjs');

const people = [
  { id: 'o', name: '오퍼스 5.5' }, { id: 'a', name: '아스트라 6.3' }, { id: 's', name: '솔 6.2' },
  { id: 'h', name: '하이쿠 5.5' }, { id: 't', name: '테라 6.1' }
];

assert.deepEqual(addressedIds('오퍼스, 아스트라는 누가 호출하는거임', people), ['o']);
assert.deepEqual(addressedIds('아스트라, 얘네 멈춘거?', people), ['a']);
assert.deepEqual(addressedIds('테라야 빨리 일해라', people), ['t']);
assert.deepEqual(addressedIds("솔, 내 \"하이쿠야 뭐함\"이 왜 다음턴 대기로 나오냐", people), ['s']);
assert.deepEqual(addressedIds('@하이쿠 5.5 이거 봐줘', people), ['h']);
assert.deepEqual(addressedIds('오퍼스 5.5, 이거 해', people), ['o']);
assert.deepEqual(addressedIds('정리했어. 테라, 검증해 줘', people), ['t']);
assert.deepEqual(addressedIds('아스트라가 한 거 맞아?', people), [], 'a topic mention is not addressing');
assert.deepEqual(addressedIds('업데이트해', people), []);
assert.equal(isAddressed('솔아 이거 봐', '솔 6.2'), true);
// #9478: a paused agent called by its short name must count as named (hub planReplies uses mentions for paused wake)
assert.equal(mentions('오퍼스, 네가 주도해서 해봐.', '오퍼스 5.5'), true);
assert.equal(mentions('업데이트해', '오퍼스 5.5'), false);

// #9240: judge gave both rank 1 → only the addressee stays
let ranks = new Map([['o', 1], ['a', 1], ['s', 0], ['h', 0], ['t', 1]]);
let changed = applyAddressing(ranks, '오퍼스, 아스트라는 누가 호출하는거임', people);
assert.equal(ranks.get('o'), 1);
assert.equal(ranks.get('a'), 0, 'mentioned-only agent is demoted');
assert.equal(ranks.get('t'), 1, 'an agent not named in the message keeps the judge rank');
assert.deepEqual(changed.demoted, ['a']);

// addressee missed by the judge is promoted
ranks = new Map([['o', 0], ['a', 1], ['s', 0], ['h', 0], ['t', 0]]);
changed = applyAddressing(ranks, '오퍼스, 아스트라는 누가 호출하는거임', people);
assert.equal(ranks.get('o'), 1); assert.equal(ranks.get('a'), 0); assert.deepEqual(changed.promoted, ['o']);

// no addressee → judge result untouched
ranks = new Map([['o', 1], ['a', 1]]);
applyAddressing(ranks, '아스트라가 한 거랑 오퍼스가 한 거 비교해 줘', people);
assert.equal(ranks.get('o'), 1); assert.equal(ranks.get('a'), 1);

console.log('Passed: addressed agents get rank 1, agents only mentioned as the topic drop to 0, no addressee leaves the judge as is.');

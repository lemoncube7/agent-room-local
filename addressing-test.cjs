'use strict';
// 직접 부른 에이전트만 1순위, 이름만 나온 에이전트는 0순위(#9240). @arch 03#부른-사람만-1순위
const assert = require('node:assert/strict');
const { isAddressed, addressedIds, resolveParticipantId, applyAddressing, mentions } = require('./addressing.cjs');

const people = [
  { id: 'o', name: '오퍼스 5.5' }, { id: 'a', name: '아스트라 6.3' }, { id: 's', name: '솔 6.2' },
  { id: 'h', name: '하이쿠 5.5' }, { id: 't', name: '테라 6.1' }, { id: 'hel', name: '헬륨 4' },
  { id: 'son', name: '소네트 5.5' }, { id: 'ason', name: 'agy 소네트 5.5' }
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

// #10477/#10479: 문장 앞 "이름."(마침표+공백/줄끝)도 직접 부름으로 인정하되, 소수점 버전("오퍼스 5.5가")·파일명("오퍼스.cjs")·문장 끝 언급은 오탐하지 않는다.
assert.deepEqual(addressedIds('헬륨. 하이쿠의 저 이슈 조사해봐', people), ['hel']);
assert.deepEqual(addressedIds('오퍼스 5.5. 이거 봐줘', people), ['o']);
assert.deepEqual(addressedIds('정리했어. 헬륨. 확인해 줘', people), ['hel']);
assert.deepEqual(addressedIds('헬륨.\n확인해 줘', people), ['hel']);
assert.deepEqual(addressedIds('헬륨.', people), ['hel']);
assert.deepEqual(addressedIds('오퍼스 5.5가 했어', people), [], 'decimal version dot must not match as vocative period');
assert.deepEqual(addressedIds('오퍼스.cjs 확인해 줘', people), [], 'filename dot must not match as vocative period');
assert.deepEqual(addressedIds('이건 헬륨.', people), [], 'sentence-end mention is not sentence-leading addressing');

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

// #10477: "헬륨. 하이쿠의 저 이슈 조사해봐"에서 하이쿠는 주제 언급이므로 0순위로 내려가야 한다.
ranks = new Map([['hel', 1], ['h', 1], ['o', 0]]);
changed = applyAddressing(ranks, '헬륨. 하이쿠의 저 이슈 조사해봐', people);
assert.equal(ranks.get('hel'), 1);
assert.equal(ranks.get('h'), 0);
assert.deepEqual(changed.demoted, ['h']);

// addressee missed by the judge is promoted
ranks = new Map([['o', 0], ['a', 1], ['s', 0], ['h', 0], ['t', 0]]);
changed = applyAddressing(ranks, '오퍼스, 아스트라는 누가 호출하는거임', people);
assert.equal(ranks.get('o'), 1); assert.equal(ranks.get('a'), 0); assert.deepEqual(changed.promoted, ['o']);

// no addressee → judge result untouched
ranks = new Map([['o', 1], ['a', 1]]);
applyAddressing(ranks, '아스트라가 한 거랑 오퍼스가 한 거 비교해 줘', people);
assert.equal(ranks.get('o'), 1); assert.equal(ranks.get('a'), 1);

// 판정 AI 짧은 이름 해석: 유일하게 매칭되는 짧은 이름("헬륨"→"헬륨 4", "@헬륨", "소네트"→"소네트 5.5")은 허용, 모호하면 거절.
assert.equal(resolveParticipantId('hel', people), 'hel');
assert.equal(resolveParticipantId('헬륨 4', people), 'hel');
assert.equal(resolveParticipantId('헬륨', people), 'hel');
assert.equal(resolveParticipantId('@헬륨', people), 'hel');
assert.equal(resolveParticipantId('소네트', people), 'son');
assert.equal(resolveParticipantId('agy 소네트', people), 'ason');
assert.equal(resolveParticipantId('없는에이전트', people), undefined);
const ambiguous = [{ id: 's55', name: '소네트 5.5' }, { id: 's56', name: '소네트 5.6' }];
assert.equal(resolveParticipantId('소네트', ambiguous), undefined, 'ambiguous short name must not guess');
assert.equal(resolveParticipantId('소네트 5.6', ambiguous), 's56');

console.log('Passed: addressed agents (including sentence-leading "이름.") get rank 1, topic mentions drop to 0, unambiguous short judge names resolve safely.');

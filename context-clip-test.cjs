'use strict';
// 방 맥락 자르기 시험: 글자 수를 정확히 확인하고, 잘린 곳에 전문 읽기 안내가 붙는지 본다.
// 실행: node context-clip-test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  clipText, clipContext, truncationNote,
  DEFAULT_RECENT_LIMIT, DEFAULT_OLDER_LIMIT, DEFAULT_TOOL_LIMIT, FULL_TOOL_LIMIT,
} = require('./context-clip.cjs');

const results = [];
function check(name, fn) {
  try { fn(); results.push([name, true]); }
  catch (error) { results.push([name, false, error.message]); }
}

check('상한 한도는 설계값과 같다(최근 6000 · 오래된 1500 · 도구 800 · 전문 30000)', () => {
  assert.equal(DEFAULT_RECENT_LIMIT, 6000);
  assert.equal(DEFAULT_OLDER_LIMIT, 1500);
  assert.equal(DEFAULT_TOOL_LIMIT, 800);
  assert.equal(FULL_TOOL_LIMIT, 30000);
});

check('정확히 한도 길이면 자르지 않는다', () => {
  const text = 'a'.repeat(6000);
  assert.equal(clipText(text, 6000, 7), text);
});

check('한도를 1자 넘으면 정확히 한도까지만 남기고 seq 안내를 붙인다', () => {
  const out = clipText('a'.repeat(6001), 6000, 7);
  assert.equal(out.indexOf('\n(잘림'), 6000, 'kept text must be exactly 6000 chars');
  assert.equal(out.slice(0, 6000), 'a'.repeat(6000));
  assert.equal(out, 'a'.repeat(6000) + truncationNote(7));
  assert.ok(out.includes('"seq":7,"full":true'));
});

check('seq가 없으면 일반 안내를 붙인다', () => {
  const out = clipText('b'.repeat(10), 4, null);
  assert.equal(out, 'bbbb' + truncationNote(null));
  assert.ok(out.includes('read_messages로 전체 보기'));
  assert.ok(!out.includes('"seq"'));
});

check('agy 최근 발언 2500자 상한이 없어졌다: 3000자 발언이 잘리지 않는다', () => {
  const body = 'c'.repeat(3000);
  assert.equal(clipContext(body, true, 1), body);
});

check('최근 발언은 6000자 넘어야 잘린다(정확한 글자 수)', () => {
  const out = clipContext('d'.repeat(6500), true, 9);
  assert.equal(out.slice(0, 6000), 'd'.repeat(6000));
  assert.ok(out.includes('"seq":9'));
});

check('오래된 맥락은 코드 블록을 줄인 뒤 1500자로 자른다', () => {
  const out = clipContext('```js\nconst x=1;\n```\n' + 'e'.repeat(2000), false, 3);
  assert.ok(!out.includes('const x=1'), 'code block should be omitted');
  assert.ok(out.includes('[code omitted]'));
  // 코드 블록을 줄인 뒤 문자열 기준으로 정확히 1500자에서 잘린다.
  assert.equal(out.indexOf('\n(잘림'), 1500);
});

check('잘림 안내는 항상 read_messages 전문 읽기 방법을 가리킨다', () => {
  const out = clipText('f'.repeat(900), 800, 42);
  assert.ok(out.includes('read_messages {"seq":42,"full":true}'));
});

// 연결 확인: 회의 프롬프트와 read_messages 경로가 새 규칙을 쓰는지 소스로 본다(DB·CLI 없이 확인 가능한 범위).
const hubSource = fs.readFileSync(path.join(__dirname, 'hub.cjs'), 'utf8');
const managedSource = fs.readFileSync(path.join(__dirname, 'managed-codex.cjs'), 'utf8');
const bridgeSource = fs.readFileSync(path.join(__dirname, 'bridge.cjs'), 'utf8');

check('hub: 조율 노트 1400자 상한이 6000자 상한으로 바뀌었다', () => {
  assert.ok(!/replace\(\/\^\\\[AGREED\\\]\[ \\t\]\*\$\/i,'\[AGREED\]'\)\.slice\(0,1400\)/.test(hubSource));
  assert.ok(hubSource.includes("'[AGREED]'),6000,null)"));
});

check('hub: 회의 프롬프트 한도 줄은 에이전트별 함수(meetingQuotaText)를 쓴다', () => {
  assert.ok(hubSource.includes('function meetingQuotaText(room)'));
  assert.ok(hubSource.includes('meetingQuotaText(plan.room)+assignmentContext'));
  assert.ok(!/fullPrompt=prompt\.replace\([^)]*formatLimitsContext\(\)/.test(hubSource));
});

check('hub: read_messages가 seq와 full을 받고 기본 응답은 800자 상한을 쓴다', () => {
  assert.ok(hubSource.includes("const full=args.full===true;"));
  assert.ok(hubSource.includes('seq!==undefined'));
  assert.ok(!/SUBSTR\(m\.body,1,800\)/.test(hubSource), 'old SUBSTR cut must be gone');
});

check('bridge: read_messages 스키마가 seq·full·limit을 노출하고 after를 필수로 두지 않는다', () => {
  const line = bridgeSource.split('\n').find(text => text.includes("'read_messages'"));
  assert.ok(line, 'read_messages schema line not found');
  assert.ok(line.includes('seq:') && line.includes('full:') && line.includes('limit:'));
  assert.ok(/optional\('read_messages'/.test(line) && /\},\[\]\)/.test(line));
});

check('managed-codex: agy 빈 응답은 JSON 원문 대신 empty_response 오류로 바뀌고 한 번 재시도한다', () => {
  assert.ok(managedSource.includes("cliCode:'empty_response'"));
  assert.ok(managedSource.includes('빈 응답(턴 '));
  assert.ok(managedSource.includes('async function runCodexOnce('));
  assert.ok(managedSource.includes('return reject(emptyResponseError(provider,1))'));
  assert.ok(managedSource.includes('emptyRetried:true'));
});

let failed = 0;
for (const [name, ok, message] of results) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' — ' + message));
  if (!ok) failed++;
}
console.log(failed ? failed + ' failed' : 'context-clip-test: all ' + results.length + ' checks passed');
process.exitCode = failed ? 1 : 0;

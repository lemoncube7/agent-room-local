'use strict';
// 에이전트 CLI 실패 재시도 시험 (#136 d): CLI가 빈 응답을 주거나 "Verification Required"만 돌려줄 때
// managed-codex.cjs의 실제 runCodex 재시도 규칙을 꺼내 가짜 CLI 호출(runCodexOnce)로 돌려 본다.
// 빈 응답은 한 번 더 보내고, 두 번째도 비면 empty_response('턴 2회') 오류로 바꾼다.
// 다른 실패(cli_error)는 재시도하지 않고 그대로 올린다. 허브·실제 CLI는 띄우지 않는다.
// 실행: node cli-failure-retry-test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'managed-codex.cjs'), 'utf8').replace(/\r\n/g, '\n');

// "function 이름(" 부터 함수 닫는 줄("\n}\n")까지 잘라낸다. 이 파일의 최상위 함수는 들여쓰기가 없어 첫 "\n}\n"이 끝이다.
function extract(head) {
  const start = source.indexOf(head);
  assert(start >= 0, `managed-codex.cjs에 ${head} 가 있어야 한다`);
  const end = source.indexOf('\n}\n', start);
  assert(end > start, `${head} 의 닫는 줄을 찾지 못함`);
  return source.slice(start, end + 3);
}

const code = [
  extract('function emptyResponseError('),
  extract('function rejectVerificationReply('),
  extract('async function runCodex('),
].join('\n');

// 호출마다 다음 결과를 돌려주는 가짜 runCodexOnce. 값이 Error면 던진다.
function harness(script) {
  const calls = [];
  const diagnoses = [];
  const sandbox = {
    Promise,
    invalidateWarm: () => {},
    diagnoseCliFailure: (provider, _code, message) => {
      diagnoses.push(message);
      return Object.assign(new Error('diag:' + message), { cliCode: 'auth_expired' });
    },
    runCodexOnce: async (...args) => {
      calls.push(args);
      const next = script.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\n;globalThis.__runCodex = runCodex;', sandbox);
  return {
    calls,
    diagnoses,
    run: () => sandbox.__runCodex('/project', 'prompt', {}, 'agy', 'gemini-4', 'high', {}),
  };
}

const emptyErr = () => Object.assign(new Error('empty'), { cliCode: 'empty_response' });
const cliErr = () => Object.assign(new Error('boom'), { cliCode: 'cli_error' });

const cases = [];
function check(name, fn) { cases.push({ name, fn }); }

check('빈 응답 한 번 뒤 두 번째 호출이 답하면 그 답을 쓴다 (재시도 1회)', async () => {
  const h = harness([emptyErr(), { reply: '정상 답' }]);
  const result = await h.run();
  assert.equal(result.reply, '정상 답');
  assert.equal(h.calls.length, 2, '빈 응답 뒤 정확히 한 번 더 보낸다');
});

check('두 번 모두 비면 empty_response 오류(턴 2회)로 실패를 표시한다 — 무한 재시도 없음', async () => {
  const h = harness([emptyErr(), emptyErr(), { reply: '호출되면 안 됨' }]);
  await assert.rejects(h.run(), err => {
    assert.equal(err.cliCode, 'empty_response', '실패 종류가 빈 응답으로 남는다');
    assert.match(err.message, /빈 응답\(턴 2회/);
    return true;
  });
  assert.equal(h.calls.length, 2, '두 번만 호출한다');
});

check('cli_error는 재시도하지 않고 그대로 올린다 (같은 실패를 되풀이하지 않음)', async () => {
  const h = harness([cliErr(), { reply: '호출되면 안 됨' }]);
  await assert.rejects(h.run(), err => err.cliCode === 'cli_error');
  assert.equal(h.calls.length, 1);
});

check('"Verification Required"만 온 답은 정상 답이 아니라 계정 문제로 진단한다', async () => {
  const h = harness([{ reply: 'Verification Required' }]);
  await assert.rejects(h.run(), err => err.cliCode === 'auth_expired');
  assert.deepEqual(h.diagnoses, ['Verification Required']);
  assert.equal(h.calls.length, 1, '진단은 재시도하지 않는다');
});

let failed = 0;
(async () => {
  for (const c of cases) {
    try {
      await c.fn();
      console.log(`ok - ${c.name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL - ${c.name}\n${err.message}`);
    }
  }
  if (failed) {
    process.exitCode = 1;
  } else {
    console.log(`Passed: CLI empty response retried once then reported as empty_response, cli_error not retried, Verification Required diagnosed (${cases.length} cases).`);
  }
})();

'use strict';
// 절전 복귀 시험 (#136 c): 시계가 크게 건너뛸 때 한도 대기·쿨다운 해제가 어떻게 되는지 본다.
// hub.cjs의 실제 recordQuotaLimit 함수를 꺼내 가짜 시계(Date.now 모의)로 실행한다. 허브는 띄우지 않는다.
// 해제 조건은 허브 주기 루프와 같다: (cliCooldown.get(id) || 0) <= Date.now().
// 실행: node sleep-resume-test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'hub.cjs'), 'utf8');
const start = source.indexOf('function recordQuotaLimit(');
const end = source.indexOf('\nconst updaterLaunchCommand', start);
assert(start >= 0 && end > start, 'hub.cjs에 recordQuotaLimit가 있어야 한다');
const fnSource = source.slice(start, end);

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const USAGE_COOLDOWN_MS = 30 * MIN;

// 한 번의 가짜 허브 상태. clock.now를 바꿔 절전·시계 보정을 흉내낸다.
function makeHub() {
  const clock = { now: 1_000_000_000_000 };
  const sandbox = {
    Date: { now: () => clock.now },
    parseQuotaResetAt: v => (typeof v === 'number' ? v : null),
    usageCooldownMs: USAGE_COOLDOWN_MS,
    observedQuotaLimits: new Map(),
    cliCooldown: new Map(),
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSource + '\n;globalThis.__record = recordQuotaLimit;', sandbox);
  return {
    clock,
    record(provider, model, error) {
      const until = sandbox.__record(provider, model, error);
      sandbox.cliCooldown.set('member', until);
      return until;
    },
    // 허브 주기 루프의 해제 판단과 같은 식
    released: () => (sandbox.cliCooldown.get('member') || 0) <= clock.now,
  };
}

const cases = [];
function check(name, fn) { cases.push({ name, fn }); }

check('리셋 시각을 알면 그 시각까지 대기하고, 절전 뒤 시각을 넘기면 바로 해제된다', () => {
  const hub = makeHub();
  const resetAt = hub.clock.now + 5 * HOUR;
  const until = hub.record('claude', 'opus', { quotaResetAt: resetAt });
  assert.equal(until, resetAt, '제공자가 준 리셋 시각을 그대로 쓴다');
  hub.clock.now += 3 * HOUR; // 노트북 절전 3시간
  assert.equal(hub.released(), false, '리셋 전에 깨어나면 계속 대기한다');
  hub.clock.now += 3 * HOUR; // 절전이 더 길어 리셋 시각을 지나 깨어남
  assert.equal(hub.released(), true, '리셋 시각을 지나 깨면 대기가 해제된다');
});

check('리셋 정보가 없으면 쿨다운 30분 뒤 해제되고, 긴 절전은 그 시간을 대신 채운다', () => {
  const hub = makeHub();
  const until = hub.record('claude', 'opus', {});
  assert.equal(until, hub.clock.now + USAGE_COOLDOWN_MS, '추정 쿨다운 30분을 쓴다');
  hub.clock.now += 2 * HOUR;
  assert.equal(hub.released(), true, '2시간 절전 뒤에는 쿨다운이 이미 끝나 있다');
});

check('같은 한도 창 안의 반복 기록은 같은 해제 시각을 쓰고, 창이 끝난 뒤 절전 복귀하면 새 시각을 쓴다', () => {
  const hub = makeHub();
  const first = hub.record('claude', 'opus', {});
  const again = hub.record('claude', 'opus', {});
  assert.equal(again, first, '같은 창에서 다시 기록해도 해제 시각이 밀리지 않는다');
  hub.clock.now += 4 * HOUR;
  const later = hub.record('claude', 'opus', {});
  assert.equal(later, hub.clock.now + USAGE_COOLDOWN_MS, '이전 창이 끝났으면 옛 시각을 되살리지 않는다');
});

check('시계가 뒤로 보정되면(예: 2시간 뒤로) 해제가 그만큼 늦어진다 — 알려진 한계로 기록', () => {
  const hub = makeHub();
  hub.record('claude', 'opus', {});
  hub.clock.now -= 2 * HOUR; // NTP 보정으로 시계가 뒤로 감
  assert.equal(hub.released(), false, '시계 보정 뒤에는 쿨다운이 다시 길게 남는다(벽시계 기준의 한계)');
  hub.clock.now += 2 * HOUR + USAGE_COOLDOWN_MS;
  assert.equal(hub.released(), true, '시계가 따라잡으면 해제된다');
});

let failed = 0;
for (const c of cases) {
  try {
    c.fn();
    console.log(`ok - ${c.name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL - ${c.name}\n${err.message}`);
  }
}
if (failed) {
  process.exitCode = 1;
} else {
  console.log(`Passed: quota/cooldown release across sleep (${cases.length} cases): reset time honored, long sleep releases, backward clock correction delays release as documented.`);
}

'use strict';
// 배포 시험 실행기: 서로 독립인 시험을 동시에 돌려 배포 시간을 줄인다.
// 시험은 모두 임시 폴더와 임의 포트(PORT 0)를 쓰므로 동시에 돌려도 서로 부딪히지 않는다.
// - 실패한 시험은 풀이 끝난 뒤 혼자 한 번 더 돌린다(동시 실행 부하로 생긴 시간 초과를 가려낸다). 다시 통과하면 FLAKY로 표시한다.
// - --serial 로 준 시험은 풀이 끝난 뒤 하나씩 돌린다(부하에 민감한 시험).
// - --marker 로 준 시험은 종료 코드 0과 함께 Passed/pass/ok 표시도 있어야 통과다(예전 RunTest와 같은 기준).
// - 끝에 시험별 걸린 시간을 긴 순서로 찍어, 다음에 줄일 곳을 보이게 한다.
// 사용: node test-runner.cjs --jobs 4 --serial a-test.cjs,b-test.cjs a-test.cjs b-test.cjs ...
const { spawn } = require('child_process');
const os = require('os');

const PASS_MARK = /\b(?:Passed|pass|ok)\b/im;
const TIMEOUT_MS = Number(process.env.TEST_RUNNER_TIMEOUT_MS || 10 * 60 * 1000);

function parseArgs(argv) {
  const out = { jobs: Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2))), serial: new Set(), marker: new Set(), tests: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--jobs') out.jobs = Math.max(1, Number(argv[++i]) || 1);
    else if (a === '--serial') String(argv[++i] || '').split(',').filter(Boolean).forEach(t => out.serial.add(t));
    else if (a === '--marker') String(argv[++i] || '').split(',').filter(Boolean).forEach(t => out.marker.add(t));
    else out.tests.push(a);
  }
  return out;
}

let MARKER = new Set();
function runOne(test) {
  return new Promise(resolve => {
    const started = Date.now();
    const chunks = [];
    const child = spawn(process.execPath, [test], { cwd: process.cwd(), env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', d => chunks.push(d));
    child.stderr.on('data', d => chunks.push(d));
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch {} }, TIMEOUT_MS);
    const finish = code => {
      clearTimeout(timer);
      const output = Buffer.concat(chunks).toString('utf8');
      const ms = Date.now() - started;
      let reason = '';
      if (timedOut) reason = `timed out after ${Math.round(TIMEOUT_MS / 1000)}s`;
      else if (code) reason = `exited with status ${code}`; // 'exit code N'은 배포 로그 종료 표시(JOB_END_MARK)에 걸려 대기 알림이 일찍 온다
      else if (MARKER.has(test) && !PASS_MARK.test(output)) reason = 'missing completion pass marker';
      resolve({ test, ms, ok: !reason, reason, output });
    };
    child.on('error', err => { chunks.push(Buffer.from(String(err && err.stack || err))); finish(1); });
    child.on('close', code => finish(code));
  });
}

function report(r, label) {
  process.stdout.write(`\n=== ${label || (r.ok ? 'PASS' : 'FAIL')} ${r.test} (${(r.ms / 1000).toFixed(1)}s)${r.ok ? '' : ' - ' + r.reason} ===\n`);
  process.stdout.write(r.output.endsWith('\n') ? r.output : r.output + '\n');
}

async function pool(tests, jobs, onDone) {
  let next = 0;
  const worker = async () => { while (next < tests.length) { const t = tests[next++]; onDone(await runOne(t)); } };
  await Promise.all(Array.from({ length: Math.min(jobs, tests.length) }, worker));
}

async function main() {
  const { jobs, serial, marker, tests } = parseArgs(process.argv.slice(2));
  MARKER = marker;
  if (!tests.length) { console.error('test-runner: no tests given'); process.exit(2); }
  const t0 = Date.now();
  const results = new Map();
  const parallel = tests.filter(t => !serial.has(t));
  const serialList = tests.filter(t => serial.has(t));
  console.log(`test-runner: ${parallel.length} tests with ${jobs} at a time, then ${serialList.length} one by one`);
  await pool(parallel, jobs, r => { results.set(r.test, r); report(r); });
  for (const t of serialList) { const r = await runOne(t); results.set(t, r); report(r); }
  const flaky = [];
  for (const r of [...results.values()].filter(r => !r.ok && !serial.has(r.test))) {
    const again = await runOne(r.test);
    report(again, again.ok ? 'RETRY PASS' : 'RETRY FAIL');
    if (again.ok) flaky.push(r.test);
    results.set(r.test, again.ok ? { ...again, flaky: true } : again);
  }
  const all = [...results.values()];
  const failed = all.filter(r => !r.ok);
  console.log('\n--- test durations (slowest first) ---');
  all.sort((a, b) => b.ms - a.ms).forEach(r => console.log(`${(r.ms / 1000).toFixed(1).padStart(7)}s  ${r.ok ? (r.flaky ? 'FLAKY' : 'ok   ') : 'FAIL '}  ${r.test}`));
  const total = ((Date.now() - t0) / 1000).toFixed(1);
  if (flaky.length) console.log(`FLAKY (failed in parallel, passed alone): ${flaky.join(', ')}`);
  if (failed.length) {
    console.log(`FAILED: ${failed.map(r => `${r.test} (${r.reason})`).join(', ')} in ${total}s`);
    process.exit(1);
  }
  console.log(`Passed: all ${all.length} tests in ${total}s`);
}

main().catch(err => { console.error(err); process.exit(1); });

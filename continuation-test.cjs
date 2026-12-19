'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-continuation-'));
for (const name of fs.readdirSync(__dirname)) {
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name)) {
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
  }
}
fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), { recursive: true });
for (const dir of ['.codex', 'local', 'home']) fs.mkdirSync(path.join(root, dir));
fs.writeFileSync(path.join(root, '.codex', 'config.toml'), '');
fs.writeFileSync(path.join(root, 'local', 'cli.json'), JSON.stringify({ codex: process.execPath }));

const promptLog = path.join(root, 'prompts.jsonl');
const controlStateFile = path.join(root, 'mock-control.json');
writeCtrl({
  primaryFail: false,
  altFail: false,
  workerTurns: 0,
  workerMode: 'promise-twice-then-done'
});

fs.writeFileSync(path.join(root, 'managed-codex.cjs'), `
const fs = require('node:fs');
exports.diagnoseCliFailure = () => ({ cliCode: 'cli_error' });
exports.discoverModels = async () => [];
exports.cliCommand = () => null;
exports.runCodex = async (project, prompt, session, provider) => {
  fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ provider: provider || 'codex', session, prompt }) + '\\n');
  const ctrl = JSON.parse(fs.readFileSync(${JSON.stringify(controlStateFile)}, 'utf8'));

  if (prompt.includes('You are the response-priority judge')) {
    return {
      id: session || 'mock-judge',
      reply: JSON.stringify({ ranks: [{ name: 'Worker', rank: 1 }] })
    };
  }

  if (prompt.includes('You are a turn-completion judge')) {
    if ((provider || 'codex') === 'codex' && ctrl.primaryFail) {
      return { id: session || 'mock-aux', reply: '', issue: { code: 'quota', message: 'quota exhausted' } };
    }
    if (provider === 'claude' && ctrl.altFail) {
      return { id: session || 'mock-aux-claude', reply: '', issue: { code: 'quota', message: 'claude exhausted' } };
    }
    if (prompt.includes('원하시면 수정하겠습니다') || prompt.includes('최종 구현 완료했습니다')) {
      return { id: session || 'mock-aux', reply: JSON.stringify({ continue: false }) };
    }
    if (prompt.includes('구현하겠습니다') || prompt.includes('계속 진행하겠습니다')) {
      return { id: session || 'mock-aux', reply: JSON.stringify({ continue: true }) };
    }
    return { id: session || 'mock-aux', reply: JSON.stringify({ continue: false }) };
  }

  if (prompt.includes('Manager') || String(session || '').includes('manager')) {
    return { id: session || 'thread-manager', reply: '검증 확인했습니다.' };
  }

  ctrl.workerTurns = (ctrl.workerTurns || 0) + 1;
  fs.writeFileSync(${JSON.stringify(controlStateFile)} + '.tmp', JSON.stringify(ctrl)); fs.renameSync(${JSON.stringify(controlStateFile)} + '.tmp', ${JSON.stringify(controlStateFile)});

  if (ctrl.workerMode === 'promise-twice-then-done') {
    if (ctrl.workerTurns === 1) {
      return { id: session || 'thread-worker', reply: '조사 끝났고 이제 구현하겠습니다.', usage: { turns: 2 } };
    }
    if (ctrl.workerTurns === 2) {
      return { id: session || 'thread-worker', reply: '계속 진행하겠습니다.', usage: { turns: 2 } };
    }
    return { id: session || 'thread-worker', reply: '최종 구현 완료했습니다.', usage: { turns: 1 } };
  }

  if (ctrl.workerMode === 'always-promise') {
    return { id: session || 'thread-worker', reply: '계속 진행하겠습니다. (' + ctrl.workerTurns + '차)', usage: { turns: 2 } };
  }

  return { id: session || 'thread-worker', reply: '원하시면 수정하겠습니다.', usage: { turns: 1 } };
};
`);

const env = { ...process.env, ROOM_PORT: '0', AGENT_ROOM_PROJECT: root, USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home') };
// Port zero disables the mirror too. Enable only its fixture in the temporary hub.
const hubFile = path.join(root, 'hub.cjs');
const source = fs.readFileSync(hubFile,'utf8').replace(/\r\n/g,'\n');
const fixtureSource = source.replace('function mirrorSessionReplies(){\n  if(draining||noBackgroundWork)return;',
  'function mirrorSessionReplies(){\n  if(draining)return;').replace(
  'const found=findSessionLogFile(provider,thread);',
  "if(thread!=='mirror-fixture'||os.homedir()!==process.env.HOME)continue; const found=findSessionLogFile(provider,thread);");
assert.ok(fixtureSource.includes("thread!=='mirror-fixture'"));
fs.writeFileSync(hubFile,fixtureSource);
delete env.OneDrive; delete env.OneDriveConsumer; delete env.OneDriveCommercial;
let hub, config, db, errors = '';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(80);
  }
  throw new Error('Timed out: ' + label + '\n' + errors.slice(-2000));
}
async function startHub() {
  fs.rmSync(path.join(root, 'local', 'hub.json'), { force: true });
  hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  hub.stderr.on('data', chunk => errors += chunk);
  config = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(root, 'local', 'hub.json'), 'utf8')); } catch { return null; } }, 'hub config');
}
async function stopHub() {
  if (!hub || hub.exitCode !== null) return;
  const closed = once(hub, 'exit');
  hub.kill();
  await closed;
}
async function control(body) {
  const cookie = 'agent_room=' + fs.readFileSync(path.join(root, 'local', 'browser-key'), 'utf8').trim();
  const response = await fetch(config.url + '/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: config.url, Cookie: cookie },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  return data;
}
async function state() {
  return (await fetch(config.url + '/state', { headers: { Authorization: 'Bearer ' + config.token } })).json();
}
// The fake CLI rewrites the control file while the test polls it; read it tolerantly and write it atomically (flaky under load, v1.0.157).
function readCtrl() { try { return JSON.parse(fs.readFileSync(controlStateFile, 'utf8')); } catch { return {}; } }
function writeCtrl(value) { fs.writeFileSync(controlStateFile + '.tmp', JSON.stringify(value)); fs.renameSync(controlStateFile + '.tmp', controlStateFile); }
// A straggling turn from the previous case must not count toward the next case.
async function untilIdle(label) { await until(async () => (await state()).members.every(m => !m.busy) && !one("SELECT 1 FROM deliveries WHERE state IN ('queued','working','submitting')"), label + ' (hub idle)'); await sleep(300); }
function run(sql, ...args) { return db.prepare(sql).run(...args); }
function all(sql, ...args) { return db.prepare(sql).all(...args); }
function one(sql, ...args) { return db.prepare(sql).get(...args); }

function readPrompts() {
  if (!fs.existsSync(promptLog)) return [];
  return fs.readFileSync(promptLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
}

(async () => {
  try {
    await startHub();
    db = new DatabaseSync(path.join(root, 'local', 'rooms.db'));
    db.exec('PRAGMA busy_timeout=5000');

    const before = new Set((await state()).rooms.map(r => r.id));
    await control({ action: 'create', name: 'continuation-test', mode: 'supervised' });
    const room = (await state()).rooms.find(r => !before.has(r.id)).id;
    run("INSERT OR IGNORE INTO members(id,room,name,state) VALUES(?,?,'user (나)','human')", 'human:' + room, room);
    run("INSERT INTO members(id,room,name,state,paused) VALUES(?,?,?,'approved',0)", 'manager', room, '소네트 5.5');
    run("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,?,?, 'dev')", 'manager', root, 'codex', 'thread-manager');
    run("INSERT INTO members(id,room,name,state,paused) VALUES(?,?,?,'approved',0)", 'worker', room, 'Worker');
    run("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,?,?, 'dev')", 'worker', root, 'codex', 'thread-worker');
    run("INSERT OR REPLACE INTO room_ranking(room,enabled,mode,judge_provider,judge_model,judge_effort) VALUES(?,1,'ranking','codex','mock','low')", room);

    // -------------------------------------------------------------------------
    // Case 1 (P0-5 + P0-6 + P0-7):
    // - Open work_unit (#originSeq) exists with remaining checklist item.
    // - User sends short follow-up "그거 이어서 해" -> judgeData includes open work_unit,
    //   and cliTurn receives [Original request context · #originSeq].
    // - Primary judge fails (quota) -> falls back to claude/haiku -> auto-continues up to 2 times
    //   even with usage.turns === 2, and Manager is NOT woken up until the final reply.
    // -------------------------------------------------------------------------
    const originSeq = Number(run(
      'INSERT INTO messages(room,author,request,body,created) VALUES(?,?,?,?,?)',
      room, 'human:' + room, 'user:origin', 'ORIGINAL_TASK_IMPLEMENT_FEATURE_X', new Date().toISOString()
    ).lastInsertRowid);
    run(
      "INSERT INTO work_units(seq,room,kind,checklist,created) VALUES(?,?,'task',?,?)",
      originSeq, room, JSON.stringify([{ text: 'Implement feature X', state: 'open' }]), new Date().toISOString()
    );
    // Insert unrelated messages so originSeq is pushed back
    for (let i = 1; i <= 8; i++) {
      run('INSERT INTO messages(room,author,request,body,created) VALUES(?,?,?,?,?)', room, 'human:' + room, 'chat:' + i, 'UNRELATED_' + i, new Date().toISOString());
    }
    writeCtrl({ primaryFail: true, altFail: false, workerTurns: 0, workerMode: 'promise-twice-then-done' });

    await control({ action: 'user_message', room, text: '@Worker 그거 이어서 해', reply_to: originSeq });

    // Wait until worker finishes 3 turns (1 initial + 2 auto-continues)
    await until(() => {
      const ctrl = readCtrl();
      return ctrl.workerTurns === 3;
    }, 'P0-5/6 worker 3 turns');
    await sleep(400);

    const prompts = readPrompts();
    const priorityJudgePrompt = prompts.find(p => p.prompt.includes('You are the response-priority judge') && p.prompt.includes('그거 이어서 해'));
    assert.ok(priorityJudgePrompt, 'priority judge must run on short follow-up');
    assert.ok(priorityJudgePrompt.prompt.includes('ORIGINAL_TASK_IMPLEMENT_FEATURE_X'), 'P0-5: judgeData must include open work_unit request');

    const workerFirstPrompt = prompts.find(p => p.session === 'thread-worker' && p.prompt.includes('그거 이어서 해'));
    assert.ok(workerFirstPrompt, 'worker must receive follow-up prompt');

    const claudeFallbackJudge = prompts.find(p => p.provider === 'claude' && p.prompt.includes('You are a turn-completion judge'));
    assert.ok(claudeFallbackJudge, 'P0-6: shouldAutoContinue must fall back to claude when primary codex fails');

    const mgrCalls = prompts.filter(p => p.session === 'thread-manager');
    assert.ok(mgrCalls.length <= 1, 'P0-7: manager must not be woken up repeatedly during auto-continue (got ' + mgrCalls.length + ')');

    // Also verify P0-5 cliTurn [Original request context] when relay_root !== inputSeq
    fs.writeFileSync(promptLog, '');
    writeCtrl({ primaryFail: false, altFail: false, workerTurns: 0, workerMode: 'optional-only' });
    const relayedSeq = Number(run(
      'INSERT INTO messages(room,author,request,body,relay_root,created) VALUES(?,?,?,?,?,?)',
      room, 'human:' + room, 'relay:test', '@Worker 이어진 지시 구현해줘', originSeq, new Date().toISOString()
    ).lastInsertRowid);
    run(
      "INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,'queued',1)",
      relayedSeq, 'worker'
    );
    await control({ action: 'user_message', room, text: '참고' });
    await until(() => readCtrl().workerTurns === 1, 'P0-5 relayed turn runs');
    await sleep(300);
    const relayedPrompts = readPrompts();
    const relayedPrompt = relayedPrompts.find(p => p.session === 'thread-worker' && p.prompt.includes('이어진 지시 구현해줘'));
    assert.ok(relayedPrompt, 'worker must receive relayed prompt');
    // 작업 단위 블록이 원문을 이미 담으면 [Original request context] 머리는 중복이라 붙이지 않는다(문서 03 '호출 맥락 전달').
    assert.ok(relayedPrompt.prompt.includes('Original request context') || relayedPrompt.prompt.includes('## Work unit #' + originSeq), 'P0-5: original request must reach the prompt (header or work unit block)');
    assert.ok(relayedPrompt.prompt.includes('ORIGINAL_TASK_IMPLEMENT_FEATURE_X'), 'P0-5: cliTurn must include original request body');

    console.log('Passed: P0-5 open work_unit & origin context, P0-6 fallback + 2x auto-continue, and P0-7 no early manager wake.');

    // -------------------------------------------------------------------------
    // Case 2 (P0-6 cap at 2 + null verdict when both judges fail + optional suggestion does not continue)
    // -------------------------------------------------------------------------
    fs.writeFileSync(promptLog, '');
    await untilIdle('before P0-6 cap case');
    writeCtrl({ primaryFail: false, altFail: false, workerTurns: 0, workerMode: 'always-promise' });
    await control({ action: 'user_message', room, text: '@Worker 새 작업 시작해' });
    await until(() => readCtrl().workerTurns >= 3, 'max 2 auto-continues (3 total turns)', 60000);
    await sleep(600);
    assert.equal(readCtrl().workerTurns, 3, 'P0-6: auto-continue must cap at 2 retries (3 total turns)');

    // Optional suggestion ("원하시면 수정하겠습니다") must not auto-continue
    writeCtrl({ primaryFail: false, altFail: false, workerTurns: 0, workerMode: 'optional-only' });
    await control({ action: 'user_message', room, text: '@Worker 상태만 봐줘' });
    await until(() => readCtrl().workerTurns === 1, 'optional reply runs once');
    await sleep(600);
    assert.equal(readCtrl().workerTurns, 1, 'P0-6: optional suggestion must not auto-continue');

    console.log('Passed: P0-6 2-retry cap and optional suggestion boundary.');

    // -------------------------------------------------------------------------
    // Case 3 (P0-7, WAIT:AGENT verifier must not be woken while a continuation is pending):
    // - Verifier waits on the worker with [[WAIT:AGENT]] (agent_waits kind='agent', ready NULL).
    // - Worker promises work twice ("구현하겠습니다", "계속 진행하겠습니다") -> continuations are scheduled.
    // - While continuations are pending, the verifier's wait must stay unready and no verifier turn runs.
    // - Only after the final reply (no nudge) is the wait released and the verifier woken exactly once.
    // -------------------------------------------------------------------------
    run("INSERT INTO members(id,room,name,state,paused) VALUES(?,?,?,'approved',0)", 'verifier', room, '검증 담당');
    run("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,?,?, 'dev')", 'verifier', root, 'codex', 'thread-manager-verifier');
    const verifierSessionPrompts = () => readPrompts().filter(p => p.session === 'thread-manager-verifier');
    fs.writeFileSync(promptLog, '');
    writeCtrl({ primaryFail: false, altFail: false, workerTurns: 0, workerMode: 'promise-twice-then-done' });
    run(
      "INSERT INTO agent_waits(member,room,kind,target,label,baseline,model,root,since_seq,ready) VALUES(?,?,'agent','worker','검증 결과 대기',0,NULL,NULL,0,NULL)",
      'verifier', room
    );
    await control({ action: 'user_message', room, text: '@Worker 검증 대상 구현 시작' });

    // While the worker is still on its continuation chain (turns 1 and 2 are promises), the verifier must not be released.
    await until(() => readCtrl().workerTurns >= 2, 'P0-7 worker reaches continuation turn');
    await sleep(300);
    const pendingWait = one("SELECT ready FROM agent_waits WHERE member='verifier'");
    assert.ok(pendingWait, 'P0-7: verifier WAIT:AGENT row was consumed while a continuation was still pending (released too early)');
    assert.equal(pendingWait.ready, null, 'P0-7: verifier WAIT:AGENT must not be released while a continuation is pending');
    assert.equal(verifierSessionPrompts().length, 0, 'P0-7: verifier must not be woken while a continuation is pending');

    // After the final reply the chain is over: the wait is released and the verifier is woken.
    await until(() => readCtrl().workerTurns === 3, 'P0-7 worker finishes chain');
    // 해제되면 hub가 같은 순간 대기 알림을 보내고 대기 행을 지운다(dispatchEventWaits). 그래서 행이 사라지는 것 자체가 해제 증거다.
    await until(() => verifierSessionPrompts().length >= 1, 'P0-7 verifier woken after release');
    await sleep(400);
    assert.equal(one("SELECT ready FROM agent_waits WHERE member='verifier'"), undefined, 'P0-7: released wait must be consumed after the wake');
    const wakes = all("SELECT body FROM messages WHERE request LIKE 'wait-wake:%' AND recipient='verifier'");
    assert.equal(wakes.length, 1, 'P0-7: exactly one wait wake must be delivered to the verifier');
    assert.ok(wakes[0].body.includes('검증 결과 대기'), 'P0-7: the wake must carry the waited label');
    assert.equal(verifierSessionPrompts().length, 1, 'P0-7: verifier must be woken exactly once after the chain ends');

    console.log('Passed: P0-7 WAIT:AGENT verifier stays asleep during pending continuation and wakes once after the final reply.');

    // Desktop fallback can use cli_sessions.thread without a desktop_bindings row.
    const sessions = path.join(root, 'home', '.codex', 'sessions');
    fs.mkdirSync(sessions, {recursive:true});
    const log = path.join(sessions, 'rollout-mirror-fixture.jsonl');
    fs.writeFileSync(log, '');
    run("INSERT INTO members(id,room,name,state) VALUES('mirror',?,'Mirror','approved')",room);
    run("INSERT INTO cli_sessions(member,project,provider,thread) VALUES('mirror',?,'codex','mirror-fixture')",root);
    const inputId = run("INSERT INTO messages(room,author,request,body,created) VALUES(?,?,'chat:mirror','test',?)",
      room,'human:'+room,new Date().toISOString()).lastInsertRowid;
    run("INSERT INTO deliveries(seq,member,state,priority) VALUES(?,'mirror','accepted',1)", inputId);
    const append = event => fs.appendFileSync(log, JSON.stringify(event)+'\n');
    const msg = (id,text,phase='commentary') => ({type:'response_item',timestamp:new Date().toISOString(),
      payload:{type:'message',id,role:'assistant',phase,content:[{type:'output_text',text}]}});
    const count = () => one("SELECT count(*) n FROM messages WHERE author='mirror'").n;
    const delivery = () => one("SELECT state FROM deliveries WHERE seq=? AND member='mirror'",inputId).state;
    const first = msg('p1','[[CALL:worker]]\n진행 중');
    // The first scan starts at EOF. Replaying the same item must be harmless.
    await until(()=>{append(first);return count()===1;},'desktop progress before task_complete');
    append(first);
    append(msg('private','[[TO:worker]]\nprivate'));
    append(msg('hidden','not public','analysis'));
    append(msg('p2','확인 완료'));
    append(msg('final','확인 완료','final_answer'));
    await until(()=>count()>=2,'second desktop commentary');
    assert.equal(count(),2);
    assert.equal(one("SELECT body FROM messages WHERE author='mirror' ORDER BY seq LIMIT 1").body,'진행 중');
    assert.equal(one("SELECT count(*) n FROM deliveries d JOIN messages m ON d.seq=m.seq WHERE m.author='mirror'").n,0);
    assert.equal(delivery(),'accepted');
    const done = {type:'event_msg',payload:{type:'task_complete',turn_id:'turn-mirror',last_agent_message:'확인 완료'}};
    append(done); append(done);
    await until(()=>delivery()==='answered','desktop final after matching progress');
    assert.equal(one("SELECT count(*) n FROM messages WHERE author='mirror' AND retracted=0 AND body='확인 완료'").n,1);
    assert.equal(one("SELECT count(*) n FROM messages WHERE author='mirror' AND request NOT LIKE 'interim:%' AND body='확인 완료'").n,1);
    console.log('Passed: Codex desktop commentary precedes completion, without duplicate routing or losing the final.');
  } catch (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    db?.close();
    await stopHub();
    removeTempRoot(root);
  }
})();

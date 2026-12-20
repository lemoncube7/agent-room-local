'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { initDb } = require('./db.cjs');
const { WAKE_CHAIN_MAX, parseWakeTagSpec, parseTempWake, createWakeManager } = require('./wake-agent.cjs');

function runUnitTests() {
  // 1. Tag parsing
  assert.deepEqual(parseWakeTagSpec('솔 6.2 / 리뷰 지원 / once'), { target: '솔 6.2', reason: '리뷰 지원', mode: 'once' });
  assert.deepEqual(parseWakeTagSpec('네온 4 | task | 구현 보조'), { target: '네온 4', reason: 'task', mode: 'once' });
  assert.deepEqual(parseWakeTagSpec('네온 4 | 구현 보조 | task'), { target: '네온 4', reason: '구현 보조', mode: 'task' });
  assert.deepEqual(parseWakeTagSpec('테라 6.1 / persistent'), { target: '테라 6.1', reason: '', mode: 'persistent' });
  assert.equal(parseWakeTagSpec('   '), null);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-unit-'));
  try {
    const { db, one, all, run } = initDb(tmp);

    run("INSERT INTO rooms (id, name) VALUES ('r1', 'Room 1')");
    run("INSERT INTO rooms (id, name) VALUES ('r2', 'Room 2')");
    const addMember = (id, name, room, { state = 'approved', paused = 1, userLocked = 0 } = {}) => {
      run("INSERT INTO members (id, room, name, state, paused, user_locked) VALUES (?, ?, ?, ?, ?, ?)", id, room, name, state, paused, userLocked);
      run("INSERT INTO cli_sessions (member, project, provider, model, effort) VALUES (?, '', 'codex', 'gpt-6.2-sol', 'medium')", id);
    };

    addMember('m_caller', 'Caller', 'r1', { paused: 0 });
    addMember('m_paused', 'PausedAgent', 'r1', { paused: 1, userLocked: 0 });
    addMember('m_locked', 'LockedAgent', 'r1', { paused: 1, userLocked: 1 });
    addMember('m_quota', 'QuotaAgent', 'r1', { paused: 1, userLocked: 0 });
    addMember('m_other', 'OtherRoomAgent', 'r2', { paused: 1, userLocked: 0 });
    addMember('m_pending', 'PendingAgent', 'r1', { state: 'pending', paused: 1 });

    let allowPersistent = false;
    const cliBusy = new Set();
    let notifyCount = 0;
    const mgr = createWakeManager({
      db,
      one,
      all,
      run,
      quotaExhausted: id => id === 'm_quota',
      cliBusy,
      notify: () => { notifyCount++; },
      readAppSettings: () => ({ allowPersistentAgentWake: allowPersistent })
    });

    // Guards: user_locked, quotaExhausted, other room, pending, self, persistent setting
    const lockedRes = mgr.wakeAgent({ room: 'r1', targetRef: 'LockedAgent', callerId: 'm_caller', reason: 'test' });
    assert.equal(lockedRes.ok, false);
    assert.match(lockedRes.error, /잠금/);

    const quotaRes = mgr.wakeAgent({ room: 'r1', targetRef: 'QuotaAgent', callerId: 'm_caller', reason: 'test' });
    assert.equal(quotaRes.ok, false);
    assert.match(quotaRes.error, /한도/);

    const otherRes = mgr.wakeAgent({ room: 'r1', targetRef: 'OtherRoomAgent', callerId: 'm_caller', reason: 'test' });
    assert.equal(otherRes.ok, false);

    const pendingRes = mgr.wakeAgent({ room: 'r1', targetRef: 'PendingAgent', callerId: 'm_caller', reason: 'test' });
    assert.equal(pendingRes.ok, false);

    const selfRes = mgr.wakeAgent({ room: 'r1', targetRef: 'Caller', callerId: 'm_caller', reason: 'test' });
    assert.equal(selfRes.ok, false);

    const persistBlocked = mgr.wakeAgent({ room: 'r1', targetRef: 'PausedAgent', callerId: 'm_caller', mode: 'persistent' });
    assert.equal(persistBlocked.ok, false);
    assert.match(persistBlocked.error, /persistent/);

    // once wake + cliBusy guard + auto re-pause
    const onceRes = mgr.wakeAgent({ room: 'r1', targetRef: 'PausedAgent', callerId: 'm_caller', reason: '검증', mode: 'once' });
    assert.equal(onceRes.ok, true);
    assert.equal(onceRes.woken, true);
    assert.equal(one('SELECT paused FROM members WHERE id=?', 'm_paused').paused, 0);
    assert.equal(parseTempWake(one('SELECT temp_wake_json FROM members WHERE id=?', 'm_paused').temp_wake_json).mode, 'once');

    cliBusy.add('m_paused');
    assert.deepEqual(mgr.completeWakeAfterTurn('m_paused'), { repaused: false, mode: 'once', busy: true });
    cliBusy.delete('m_paused');
    // Do NOT repause while a mirrored/accepted delivery is still in-flight
    run("INSERT INTO messages (seq, room, author, request, body, created) VALUES (9, 'r1', 'human:나', 'req-9', '미러 턴', datetime('now'))");
    run("INSERT INTO deliveries (seq, member, state, priority) VALUES (9, 'm_paused', 'accepted', 1)");
    assert.deepEqual(mgr.completeWakeAfterTurn('m_paused'), { repaused: false, mode: 'once', pending: true });
    run("UPDATE deliveries SET state='answered' WHERE seq=9 AND member='m_paused'");
    const doneOnce = mgr.completeWakeAfterTurn('m_paused');
    assert.equal(doneOnce.repaused, true);
    assert.equal(one('SELECT paused, temp_wake_json FROM members WHERE id=?', 'm_paused').paused, 1);
    assert.equal(one('SELECT paused, temp_wake_json FROM members WHERE id=?', 'm_paused').temp_wake_json, null);

    // 깨웠는데 턴을 한 번도 받지 못한 once 에이전트는 오래 놀면 다시 일시정지된다(받을 턴이 있으면 그대로 둔다)
    const idleWake = mgr.wakeAgent({ room: 'r1', targetRef: 'PausedAgent', callerId: 'm_caller', reason: '안 쓰일 수 있음', mode: 'once' });
    assert.equal(idleWake.ok, true);
    assert.equal(mgr.expireIdleWakes(10 * 60 * 1000), 0, 'a fresh wake is kept');
    assert.equal(mgr.expireIdleWakes(10 * 60 * 1000, Date.now() + 11 * 60 * 1000), 1, 'an old unused wake is paused again');
    assert.equal(one('SELECT paused FROM members WHERE id=?', 'm_paused').paused, 1);

    // task wake + completeWakeForUnit
    db.exec('CREATE TABLE IF NOT EXISTS work_units(seq INTEGER PRIMARY KEY, room TEXT, title TEXT, closed_at TEXT)');
    run("INSERT INTO messages (seq, room, author, request, body, created) VALUES (10, 'r1', 'human:나', 'req-10', '작업 요청', datetime('now'))");
    run("INSERT INTO work_units (seq, room, title) VALUES (10, 'r1', '작업 10')");
    run("INSERT INTO work_units (seq, room, title) VALUES (20, 'r2', '다른 방 작업')");
    assert.equal(mgr.wakeAgent({room:'r1',targetRef:'PausedAgent',mode:'task'}).ok, false);
    assert.equal(mgr.wakeAgent({room:'r1',targetRef:'PausedAgent',mode:'task',unitSeq:20}).ok, false);
    const taskRes = mgr.wakeAgent({ room: 'r1', targetRef: 'PausedAgent', callerId: 'm_caller', reason: '단위 작업', mode: 'task', unitSeq: 10 });
    assert.equal(taskRes.ok, true);
    assert.equal(mgr.completeWakeForUnit(20), 0);
    mgr.reconcileWakesOnStartup();
    assert.equal(one('SELECT paused FROM members WHERE id=?','m_paused').paused, 0);
    assert.equal(mgr.completeWakeAfterTurn('m_paused').repaused, false);
    assert.equal(one('SELECT paused FROM members WHERE id=?', 'm_paused').paused, 0);
    assert.equal(mgr.completeWakeForUnit(10), 1);
    assert.equal(one('SELECT paused, temp_wake_json FROM members WHERE id=?', 'm_paused').paused, 1);
    assert.equal(one('SELECT temp_wake_json FROM members WHERE id=?', 'm_paused').temp_wake_json, null);
    run("UPDATE members SET paused=0, temp_wake_json=? WHERE id='m_paused'", JSON.stringify({mode:'task',unitSeq:null}));
    mgr.reconcileWakesOnStartup();
    assert.equal(one('SELECT paused FROM members WHERE id=?','m_paused').paused, 1);

    // clearWakeOnUserAction cancels temp_wake_json
    mgr.wakeAgent({ room: 'r1', targetRef: 'PausedAgent', callerId: 'm_caller', reason: '취소 테스트', mode: 'once' });
    mgr.clearWakeOnUserAction('m_paused');
    assert.equal(one('SELECT temp_wake_json FROM members WHERE id=?', 'm_paused').temp_wake_json, null);
    assert.equal(mgr.completeWakeAfterTurn('m_paused').repaused, false);

    // Chain depth limit (WAKE_CHAIN_MAX = 3)
    addMember('m_c2', 'Chain2', 'r1', { paused: 1 });
    addMember('m_c3', 'Chain3', 'r1', { paused: 1 });
    addMember('m_c4', 'Chain4', 'r1', { paused: 1 });
    run('UPDATE members SET paused=1, temp_wake_json=NULL WHERE id=?', 'm_paused');
    assert.equal(mgr.wakeAgent({ room: 'r1', targetRef: 'PausedAgent', callerId: 'm_caller', mode: 'once' }).ok, true); // depth 1
    assert.equal(mgr.wakeAgent({ room: 'r1', targetRef: 'Chain2', callerId: 'm_paused', mode: 'once' }).ok, true); // depth 2
    assert.equal(mgr.wakeAgent({ room: 'r1', targetRef: 'Chain3', callerId: 'm_c2', mode: 'once' }).ok, true); // depth 3
    const chain4 = mgr.wakeAgent({ room: 'r1', targetRef: 'Chain4', callerId: 'm_c3', mode: 'once' });
    assert.equal(chain4.ok, false);
    assert.match(chain4.error, new RegExp(String(WAKE_CHAIN_MAX)));

    // persistent allowed when app setting is true
    allowPersistent = true;
    const persistOk = mgr.wakeAgent({ room: 'r1', targetRef: 'Chain4', callerId: 'm_caller', mode: 'persistent' });
    assert.equal(persistOk.ok, true);
    assert.equal(one('SELECT paused, temp_wake_json FROM members WHERE id=?', 'm_c4').paused, 0);
    assert.equal(one('SELECT temp_wake_json FROM members WHERE id=?', 'm_c4').temp_wake_json, null);

    // reconcileWakesOnStartup
    run("UPDATE members SET paused=0, temp_wake_json=? WHERE id='m_paused'", JSON.stringify({ mode: 'once', reason: 'stale' }));
    run("UPDATE work_units SET closed_at=datetime('now') WHERE seq=10");
    run("UPDATE members SET paused=0, temp_wake_json=? WHERE id='m_c2'", JSON.stringify({ mode: 'task', unitSeq: 10 }));
    run("INSERT INTO messages (seq, room, author, request, body, created) VALUES (11, 'r1', 'human:나', 'req-11', '대기', datetime('now'))");
    run("INSERT INTO deliveries (seq, member, state, priority) VALUES (11, 'm_c3', 'queued', 1)");
    run("UPDATE members SET paused=0, temp_wake_json=? WHERE id='m_c3'", JSON.stringify({ mode: 'once', reason: 'active-queued' }));

    const reconciled = mgr.reconcileWakesOnStartup();
    assert.equal(reconciled, 2);
    assert.equal(one('SELECT paused, temp_wake_json FROM members WHERE id=?', 'm_paused').paused, 1);
    assert.equal(one('SELECT paused, temp_wake_json FROM members WHERE id=?', 'm_c2').paused, 1);
    assert.equal(one('SELECT paused FROM members WHERE id=?', 'm_c3').paused, 0); // kept awake because queued delivery exists
    assert.ok(notifyCount > 0);
    db.close();
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  }
}

async function runHubIntegrationTest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-hub-'));
  const procs = [];
  const copyList = [
    'hub.cjs', 'remote-request-security.cjs', 'shared-sync.cjs', 'shared-route.cjs',
    'shared-cutover.cjs', 'shared-direct.cjs', 'shared-tls.cjs', 'shared-tunnel.cjs',
    'shared-cloudflared.cjs', 'shared-consensus.cjs', 'shared-replication.cjs',
    'shared-permissions.cjs', 'db.cjs', 'limits.cjs', 'usage-budget.cjs',
    'verify-cache.cjs', 'wake-agent.cjs','handoff-packet.cjs','addressing.cjs', 'context-clip.cjs', 'supervise-mode.cjs',
    'meeting-scope.cjs', 'cli-versions.cjs', 'updater.cjs', 'bridge.cjs',
    'handoff.cjs', 'git-guard.cjs', 'work-insights.cjs', 'status-board.cjs',
    'project-ledger.cjs', 'index.html', 'VERSION'
  ];
  for (const name of copyList) {
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
  }
  fs.mkdirSync(path.join(root, '.codex'));
  fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
  fs.writeFileSync(path.join(root, 'managed-codex.cjs'), `
const fs = require('node:fs'), path = require('node:path');
exports.runCodex = async (project, prompt, session, provider) => {
  if (!session) return { id: 's-' + provider, reply: 'Started' };
  if (prompt.includes('Display name:"Worker"') && prompt.includes('Wake helper')) {
    return { id: session, reply: '[[WAKE: Helper / 보조 확인 / once]]\\n[[CALL:Helper]]\\nHelper 확인 부탁' };
  }
  if (prompt.includes('Display name:"Helper"') && prompt.includes('Helper 확인 부탁')) {
    return { id: session, reply: '확인 완료\\n[[DONE]]' };
  }
  return { id: session, reply: '[[AGENT_ROOM_NO_REPLY]]' };
};
exports.runWarmJudge = async () => ({ id: 'j', reply: '{}' });
exports.disposeWarmJudge = () => {};
exports.runHostTurn = async () => { throw Error('no-host'); };
exports.closeAgentHost = () => {};
`);

  let port = 0;
  try {
    const hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], {
      env: { ...process.env, AGENT_ROOM_PORT: '0', AGENT_ROOM_DATA: path.join(root, 'local'), AGENT_ROOM_NO_OPEN: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    procs.push(hub);
    let hubErr = '';
    hub.stderr.on('data', d => { hubErr += d; });
    port = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Hub start timeout: ' + hubErr)), 12000);
      hub.stdout.on('data', d => {
        buf += d;
        const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      hub.once('exit', code => { clearTimeout(timer); reject(new Error('Hub exited ' + code + ': ' + hubErr)); });
    });

    const base = `http://127.0.0.1:${port}`;
    const cookie = 'agent_room=' + fs.readFileSync(path.join(root, 'local/browser-key'), 'utf8').trim();
    const api = async (p, body) => {
      const r = await fetch(base + p, body ? {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: base, Cookie: cookie },
        body: JSON.stringify(body)
      } : { headers: { Cookie: cookie } });
      const data = await r.json();
      assert.equal(r.ok, true, `${p} failed: ${JSON.stringify(data)}`);
      return data;
    };

    const created = await api('/control', { action: 'create', name: 'WakeRoom' });
    const roomId = created.rooms[0].id;
    await api('/control', { action: 'set_project', room: roomId, project: root, roomOnly: true, applyMcp: false });
    await api('/control', { action: 'new_agent', room: roomId, name: 'Worker', provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium' });
    await api('/control', { action: 'new_agent', room: roomId, name: 'Helper', provider: 'claude', model: 'sonnet', effort: 'medium' });

    const waitUntil = async (fn, msg, ms = 10000) => {
      const deadline = Date.now() + ms;
      let lastSt;
      while (Date.now() < deadline) {
        const st = await api('/state');
        lastSt = st;
        if (fn(st)) return st;
        await new Promise(r => setTimeout(r, 120));
      }
      throw new Error('Timeout: ' + msg + ' members=' + JSON.stringify((lastSt?.members || []).map(m => ({ id: m.id, name: m.name, state: m.state, paused: m.paused, tempWake: m.tempWake, busy: m.busy }))) + ' msgs=' + JSON.stringify((lastSt?.messages || []).map(m => ({ seq: m.seq, author: m.author, body: m.body.slice(0, 80) }))));
    };

    const stApproved = await waitUntil(st => {
      const w = st.members.find(m => m.name === 'Worker');
      const h = st.members.find(m => m.name === 'Helper');
      return w?.state === 'approved' && h?.state === 'approved' && !w.busy && !h.busy;
    }, 'agents approved');
    const workerId = stApproved.members.find(m => m.name === 'Worker').id;
    const helperId = stApproved.members.find(m => m.name === 'Helper').id;

    // Pause Helper (unlocked) and send a missed human message first (should NOT be requeued on temp wake)
    await api('/control', { action: 'pause_agent', room: roomId, participant: helperId, paused: true });
    await api('/control', { action: 'user_message', room: roomId, text: '@Worker Wake helper' });

    await waitUntil(st => {
      const h = st.members.find(m => m.id === helperId);
      const hasHelperReply = st.messages.some(m => m.author === helperId && m.body.includes('확인 완료'));
      return hasHelperReply && h.paused === true && !h.tempWake;
    }, 'Helper woken once, replied, and auto-repaused');

    // Now lock Helper via lock_agent and verify wake is blocked
    await api('/control', { action: 'lock_agent', room: roomId, participant: helperId, locked: true });
    const lockedState = await api('/state');
    const hLocked = lockedState.members.find(m => m.id === helperId);
    assert.equal(hLocked.userLocked, true);
    assert.equal(hLocked.paused, true);

    await api('/control', { action: 'user_message', room: roomId, text: '@Worker Wake helper' });
    const afterLocked = await waitUntil(
      st => st.messages.some(m => m.body.includes('잠금 상태라 활성화할 수 없어요')),
      'locked wake warning note'
    );
    assert.equal(afterLocked.members.find(m => m.id === helperId).paused, true);
    assert.equal(afterLocked.members.find(m => m.id === helperId).userLocked, true);
  } finally {
    for (const p of procs) {
      try { p.kill(); } catch {}
    }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  }
}

(async () => {
  runUnitTests();
  await runHubIntegrationTest();
  console.log('wake-agent-test: all assertions passed');
})().catch(err => {
  console.error(err);
  process.exit(1);
});

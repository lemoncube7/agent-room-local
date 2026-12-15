'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Session rotation & self-handoff test (#7969 Stage 2 + #8000 item 6):
// Verifies rotate_session MCP tool & [[ROTATE_SESSION:...]] fallback tag (including silent turn),
// explicit per-rotation user approval + restart persistence, rejection keeping current session,
// session_history archiving, hub-enriched self-handoff context, metadata preservation,
// rollback on both throw and result.issue (without NULL overwrite), and duplicate/WAIT/paused guards.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-rotate-'));
for (const name of fs.readdirSync(__dirname)) {
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
}
fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), { recursive: true });
for (const dir of ['.codex', 'local', 'home', 'docs/architecture']) fs.mkdirSync(path.join(root, dir), { recursive: true });
fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
fs.writeFileSync(path.join(root, 'local/cli.json'), JSON.stringify({ codex: process.execPath, claude: process.execPath }));
fs.writeFileSync(path.join(root, 'local/settings.json'), JSON.stringify({ agentHosts: false }));

fs.writeFileSync(path.join(root, 'managed-codex.cjs'), `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
exports.diagnoseCliFailure = () => ({ cliCode: 'cli_error' });
exports.discoverModels = async () => [];
exports.cliCommand = () => null;
function mcp(options, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [options.roomBridge, 'room'], {
      env: { ...process.env, AGENT_ROOM_TURN: options.roomToolToken },
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true
    });
    let buf = '', id = 0;
    const waiting = new Map(), out = [];
    child.stdout.on('data', c => {
      buf += c;
      for (let i = buf.indexOf('\\n'); i >= 0; i = buf.indexOf('\\n')) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        waiting.get(m.id)?.(m);
      }
    });
    const rpc = (method, params) => new Promise(r => {
      const n = ++id; waiting.set(n, r);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\\n');
    });
    (async () => {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mock', version: '1' } });
      const list = await rpc('tools/list', {});
      out.push('TOOLS:' + list.result.tools.map(t => t.name).join(','));
      for (const [name, args] of calls) {
        const r = await rpc('tools/call', { name, arguments: args });
        out.push(name + ':' + (r.result.isError ? 'ERR ' : 'OK ') + r.result.content[0].text);
      }
      child.stdin.end();
      resolve(out);
    })().catch(reject);
  });
}
exports.runCodex = async (project, prompt, session, provider, model, effort, options = {}) => {
  const p = String(prompt);
  const reqPart = p.split('\\n\\n').at(-1);
  const logFile = path.join(project, 'rotate-turns.json');
  const turns = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  turns.push({ idx: turns.length + 1, session: session || null, model: model || null, hasHandoff: p.includes('[Self-Handoff Context (New Session)]'), prompt: p });
  fs.writeFileSync(logFile, JSON.stringify(turns, null, 2));

  if (reqPart.includes('ROTATE-MCP-FLOW') && !p.includes('session-handoff')) {
    const out = await mcp(options, [
      ['checklist', { items: ['1단계 조사', '2단계 구현'] }],
      ['rotate_session', { goal: '세션 정리', done: '1차 조사', failed: '구방식', open: '테스트', next: '새 세션에서 수정', reason: '컨텍스트 비대화' }],
      ['rotate_session', { goal: '중복', next: '중복' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-rotate.json'), JSON.stringify(out));
    return { id: session || 'old-thread-1', reply: '1차 턴 마무리 후 승인 대기합니다.' };
  }
  if (p.includes('session-handoff') && p.includes('컨텍스트 비대화')) {
    return { id: 'new-thread-2', reply: '새 세션 이어가기 완료' };
  }
  if (reqPart.includes('ROTATE-TAG-ISSUE') && !p.includes('session-handoff')) {
    return { id: session || 'new-thread-2', reply: '[[ROTATE_SESSION: 실패 복구 테스트 | 다음 행동 | 완료 | 실패 | 미확인 | 이슈 롤백]]' };
  }
  if (p.includes('session-handoff') && p.includes('이슈 롤백')) {
    return { id: null, reply: 'CLI 오류', issue: { code: 'cli_error', message: 'Simulated result.issue failure' } };
  }
  if (reqPart.includes('ROTATE-REJECT-FLOW') && !p.includes('session-handoff')) {
    const out = await mcp(options, [
      ['rotate_session', { goal: '거절 테스트', next: '유지 확인', reason: '거절 경로' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-reject.json'), JSON.stringify(out));
    return { id: session || 'new-thread-2', reply: '' }; // silent turn!
  }
  if (reqPart.includes('ROTATE-WAIT-SKIP') && !p.includes('session-handoff')) {
    const out = await mcp(options, [
      ['rotate_session', { goal: '대기 중 교체 금지', next: '사용자 답 후' }],
      ['ask_user', { question: '세션 교체 후 hub.cjs 작업을 계속 진행할까요?', type: 'ox' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-wait.json'), JSON.stringify(out));
    return { id: session || 'new-thread-2', reply: '사용자 확인 대기' };
  }
  if (reqPart.includes('ROTATE-RACE-FLOW') && !p.includes('session-handoff')) {
    return { id: session || 'old-thread-1', reply: '[[ROTATE_SESSION: 경쟁 조건 테스트 | 새 세션으로 | 완료 | 없음 | 없음 | 경쟁 보존]]' };
  }
  if (p.includes('session-handoff') && p.includes('경쟁 보존')) {
    return { id: 'new-thread-3', reply: '경쟁 조건 교체 완료' };
  }
  if (reqPart.includes('BUSY-HOLD-TURN') && !p.includes('session-handoff')) {
    const gate = path.join(project, 'busy-release.flag');
    const end = Date.now() + 10000;
    while (!fs.existsSync(gate) && Date.now() < end) await new Promise(r => setTimeout(r, 80));
    return { id: session || 'old-thread-1', reply: '다른 턴 정상 완료' };
  }
  return { id: session || 'new-thread-2', reply: '일반 응답' };
};
`);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const env = { ...process.env, ROOM_PORT: '0', AGENT_ROOM_PROJECT: root, USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home') };
delete env.OneDrive; delete env.OneDriveConsumer; delete env.OneDriveCommercial;
let hub, config, errors = '';

async function until(check, label, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await check();
    if (v) return v;
    await sleep(200);
  }
  throw Error('Timed out: ' + label + ' turns=' + JSON.stringify(readTurns().map(t => ({ idx: t.idx, session: t.session }))) + '\n' + errors.slice(-2000));
}

async function startHub() {
  hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  hub.stderr.on('data', p => { errors += p; });
  config = await until(() => {
    try { return JSON.parse(fs.readFileSync(path.join(root, 'local/hub.json'), 'utf8')); } catch { return null; }
  }, 'hub.json');
}

async function stopHub() {
  if (!hub) return;
  hub.kill();
  await once(hub, 'exit').catch(() => {});
  try { fs.unlinkSync(path.join(root, 'local/hub.json')); } catch {}
}

async function control(body) {
  const cookie = 'agent_room=' + fs.readFileSync(path.join(root, 'local/browser-key'), 'utf8').trim();
  const r = await fetch(config.url + '/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: config.url, Cookie: cookie },
    body: JSON.stringify(body)
  });
  const data = await r.json();
  assert.equal(r.status, 200, JSON.stringify(data));
  return data;
}

const state = async () => (await fetch(config.url + '/state', { headers: { Authorization: 'Bearer ' + config.token } })).json();
const readTurns = () => { const f = path.join(root, 'rotate-turns.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : []; };

async function main() {
  await startHub();
  const db = new DatabaseSync(path.join(root, 'local/rooms.db'));
  db.exec('PRAGMA busy_timeout=5000');

  try {
    const before = new Set((await state()).rooms.map(r => r.id));
    await control({ action: 'create', name: 'rotate-test' });
    const room = (await state()).rooms.find(r => !before.has(r.id)).id;

    const agentId = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state,role) VALUES(?,?,'클로드','approved','백엔드 담당')").run(agentId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,effort,permission_profile,turns,input_tokens) VALUES(?,?,'claude','claude-opus-4-6','old-thread-1','high','dev',5,1000)").run(agentId, root);

    // 1. Send user request + create owned task; verify it pauses for explicit user approval (does NOT auto-rotate)
    await control({ action: 'user_message', room, text: '@클로드 ROTATE-MCP-FLOW' });
    db.prepare("INSERT INTO handoff_tasks(room,title,summary,next,status,owner,files,revision,updated) VALUES(?,?,?,?,'open',?,?,1,?)")
      .run(room, '허브 수정', '허브 수정 요약', '코드 반영', agentId, 'hub.cjs', new Date().toISOString());

    await until(async () => fs.existsSync(path.join(root, 'mcp-rotate.json')) && (await state()).members.every(m => !m.busy), 'rotate await approval');
    const mcpRotate = JSON.parse(fs.readFileSync(path.join(root, 'mcp-rotate.json'), 'utf8'));
    assert.ok(mcpRotate[0].includes('rotate_session'));
    assert.match(mcpRotate[1], /checklist:OK/);
    assert.match(mcpRotate[2], /rotate_session:OK/);
    assert.match(mcpRotate[2], /costNote/, 'rotate_session response carries the cost/benefit note');
    assert.match(mcpRotate[2], /needsUserApproval/, 'rotate_session response says the user must approve');
    assert.match(mcpRotate[3], /rotate_session:ERR/, 'duplicate rotate_session in same turn must be rejected');

    // Must NOT have rotated yet!
    assert.equal(readTurns().length, 1, 'must NOT auto-rotate before user approval');
    const q1 = (await state()).questions.find(q => q.room === room && q.id.startsWith('rot:'));
    assert.ok(q1, 'approval question card must exist');
    assert.match(q1.details || '', /비용·이득\(추정\):.*교체하면/, 'approval card details carry the cost/benefit note');
    assert.match(q1.details || '', /측정값 없음|캐시 적중/, 'unknown values say 측정값 없음');

    // Restart hub while awaiting approval -> pending_handoff and question card must survive restart!
    await stopHub();
    await startHub();
    const qAfterRestart = (await state()).questions.find(q => q.room === room && q.id === q1.id);
    assert.ok(qAfterRestart, 'approval question card must survive hub restart');

    // Approve rotation -> archives old-thread-1 and continues on fresh null session
    await control({ action: 'answer_question', room, id: q1.id, answer: '승인: 새 세션으로 교체' });
    await until(async () => readTurns().length >= 2 && (await state()).members.every(m => !m.busy), 'rotate mcp 2 turns');

    const turns1 = readTurns();
    assert.equal(turns1[0].session, 'old-thread-1');
    assert.equal(turns1[1].session, null, 'turn 2 must start with fresh null session');
    assert.equal(turns1[1].hasHandoff, true);
    assert.ok(turns1[1].prompt.includes('Goal: 세션 정리'));
    assert.ok(turns1[1].prompt.includes('ROTATE-MCP-FLOW'));
    assert.ok(turns1[1].prompt.includes('2단계 구현'));
    assert.ok(turns1[1].prompt.includes('hub.cjs'));

    const sessionRow1 = db.prepare('SELECT * FROM cli_sessions WHERE member=?').get(agentId);
    assert.equal(sessionRow1.thread, 'new-thread-2');
    assert.equal(sessionRow1.pending_handoff, null);
    assert.equal(sessionRow1.rollback_thread, null);
    assert.equal(sessionRow1.turns, 7);
    assert.equal(sessionRow1.model, 'claude-opus-4-6');
    assert.equal(sessionRow1.permission_profile, 'dev');

    const hist1 = db.prepare('SELECT * FROM session_history WHERE member=? ORDER BY id ASC').all(agentId);
    assert.equal(hist1.length, 1);
    assert.equal(hist1[0].thread, 'old-thread-1');
    assert.equal(hist1[0].status, 'archived');

    // 2. Fallback tag + result.issue failure -> rollback must NOT be overwritten with NULL!
    await control({ action: 'user_message', room, text: '@클로드 ROTATE-TAG-ISSUE' });
    const q2 = await until(async () => (await state()).questions.find(q => q.room === room && q.id.startsWith('rot:')), 'tag rotation approval');
    await control({ action: 'answer_question', room, id: q2.id, answer: '승인: 새 세션으로 교체' });
    await until(async () => readTurns().length >= 4 && (await state()).members.every(m => !m.busy), 'result.issue rollback test');

    const sessionRow2 = db.prepare('SELECT * FROM cli_sessions WHERE member=?').get(agentId);
    assert.equal(sessionRow2.thread, 'new-thread-2', 'result.issue rollback must preserve previous thread (not overwrite with NULL)');
    assert.equal(sessionRow2.rollback_thread, null);
    assert.equal(sessionRow2.pending_handoff, null);
    const hist2 = db.prepare('SELECT * FROM session_history WHERE member=? ORDER BY id DESC').get(agentId);
    assert.equal(hist2.status, 'rollback');

    // 3. Silent turn rotation request + user rejection -> keeps current session, no history row added
    await control({ action: 'user_message', room, text: '@클로드 ROTATE-REJECT-FLOW' });
    const q3 = await until(async () => (await state()).questions.find(q => q.room === room && q.id.startsWith('rot:')), 'silent rotation approval');
    await control({ action: 'answer_question', room, id: q3.id, answer: '거절: 현재 세션 유지' });
    const sessionAfterReject = db.prepare('SELECT * FROM cli_sessions WHERE member=?').get(agentId);
    assert.equal(sessionAfterReject.thread, 'new-thread-2');
    assert.equal(sessionAfterReject.pending_handoff, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM session_history WHERE member=?').get(agentId).c, 2);

    // 4. rotate_session alongside ask_user must NOT create rotation approval while waiting on user
    await control({ action: 'user_message', room, text: '@클로드 ROTATE-WAIT-SKIP' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-wait.json')) && (await state()).members.every(m => !m.busy), 'wait skip');
    assert.equal((await state()).questions.some(q => q.room === room && q.id.startsWith('rot:')), false, 'must NOT create rot: card when ask_user is active');

    // 5. Session history list & restore with explicit approval (preserving current session)
    const histRes = await control({ action: 'list_session_history', room, participant: agentId });
    assert.equal(histRes.ok, true);
    assert.ok(histRes.history.length >= 2);
    const archivedOld = histRes.history.find(h => h.thread === 'old-thread-1');
    assert.ok(archivedOld && archivedOld.handoff?.goal === '세션 정리' && archivedOld.reason === '컨텍스트 비대화' && archivedOld.turns === 6);

    // Unconfirmed restore creates rest: approval card without changing thread yet
    const reqRestore = await control({ action: 'restore_session', room, participant: agentId, historyId: archivedOld.id });
    assert.equal(reqRestore.awaitingApproval, true);
    const restQ = (await state()).questions.find(q => q.room === room && q.id.startsWith('rest:'));
    assert.ok(restQ, 'restore_session without confirmed:true must create approval card');
    assert.equal(db.prepare('SELECT thread FROM cli_sessions WHERE member=?').get(agentId).thread, 'new-thread-2');

    // Approve restore -> switches to old-thread-1 AND archives new-thread-2 so current session is NOT lost
    await control({ action: 'answer_question', room, id: restQ.id, answer: '승인: 이전 세션으로 복귀' });
    assert.equal(db.prepare('SELECT thread FROM cli_sessions WHERE member=?').get(agentId).thread, 'old-thread-1');
    assert.equal(db.prepare('SELECT status FROM session_history WHERE id=?').get(archivedOld.id).status, 'restored');
    const preservedCurrent = db.prepare('SELECT * FROM session_history WHERE member=? AND thread=? ORDER BY id DESC LIMIT 1').get(agentId, 'new-thread-2');
    assert.ok(preservedCurrent, 'current session must be archived in session_history upon restore');

    // 7. Approval race-condition guards (#8020 / #8000 item 14):
    // 7a. Start a rotation request (awaiting_approval) + also create a second open rest: approval card
    await control({ action: 'user_message', room, text: '@솔 ROTATE-RACE-FLOW' });
    const raceRotQ = await until(async () => (await state()).questions.find(q => q.room === room && q.id.startsWith('rot:')), 'race rot question');
    await control({ action: 'restore_session', room, participant: agentId, historyId: preservedCurrent.id });
    const raceRestQ = (await state()).questions.find(q => q.room === room && q.id.startsWith('rest:'));
    assert.ok(raceRestQ, 'rest approval card created alongside rot card');

    // 7b. Trigger a slow/busy turn while both approval cards are open
    const gateFile = path.join(root, 'busy-release.flag');
    await control({ action: 'user_message', room, text: '@솔 BUSY-HOLD-TURN' });
    await until(async () => (await state()).members.find(m => m.id === agentId)?.busy, 'agent busy during BUSY-HOLD-TURN');

    // While busy, approving rot: or rest: MUST fail with retryable error AND leave both cards open!
    const rawControl = async (body) => {
      const cookie = 'agent_room=' + fs.readFileSync(path.join(root, 'local/browser-key'), 'utf8').trim();
      const r = await fetch(config.url + '/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: config.url, Cookie: cookie },
        body: JSON.stringify(body)
      });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const busyRot = await rawControl({ action: 'answer_question', room, id: raceRotQ.id, answer: '승인: 새 세션으로 교체' });
    assert.equal(busyRot.status, 400, 'rot approval while busy must be rejected');
    const busyRest = await rawControl({ action: 'answer_question', room, id: raceRestQ.id, answer: '승인: 이전 세션으로 복귀' });
    assert.equal(busyRest.status, 400, 'rest approval while busy must be rejected');
    const stillOpenWhileBusy = (await state()).questions.filter(q => q.id === raceRotQ.id || q.id === raceRestQ.id);
    assert.equal(stillOpenWhileBusy.length, 2, 'failed approvals while busy must keep both cards open for retry');

    // 7c. Release the other turn; once it finishes, pending_handoff(awaiting_approval) MUST STILL be preserved!
    fs.writeFileSync(gateFile, 'go');
    await until(async () => (await state()).messages.some(m => m.body === '다른 턴 정상 완료') && !(await state()).members.find(m => m.id === agentId)?.busy, 'other turn done');
    const preservedPending = JSON.parse(db.prepare('SELECT pending_handoff FROM cli_sessions WHERE member=?').get(agentId).pending_handoff || 'null');
    assert.equal(preservedPending?.status, 'awaiting_approval', 'other turn completion must preserve pending_handoff awaiting_approval');

    // 7d. Now approving raceRotQ succeeds, switches to new-thread-3, AND cleans up stale raceRestQ!
    await control({ action: 'answer_question', room, id: raceRotQ.id, answer: '승인: 새 세션으로 교체' });
    await until(async () => (await state()).messages.some(m => m.body === '경쟁 조건 교체 완료') && !(await state()).members.find(m => m.id === agentId)?.busy, 'race rotation completed');
    assert.equal(db.prepare('SELECT thread FROM cli_sessions WHERE member=?').get(agentId).thread, 'new-thread-3');
    const staleCardsAfterSuccess = (await state()).questions.filter(q => q.member === agentId && (q.id.startsWith('rot:') || q.id.startsWith('rest:')));
    assert.equal(staleCardsAfterSuccess.length, 0, 'successful rotation must close all stale rot:/rest: cards for that member');

    // 8. 프롬프트 앞부분 보존: 정적·준정적 블록(고정 메모·결정 목록)이 매 턴 바뀌는 방 상태(Room status)보다 앞에 온다.
    await control({ action: 'room_memo', room, memo: 'PINNED-MEMO-LINE 고정 메모' });
    const pfxId = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state,role) VALUES(?,?,'앞부분','approved','시험')").run(pfxId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,effort,permission_profile,turns,input_tokens) VALUES(?,?,'claude','claude-opus-4-6','pfx-thread','high','dev',1,100)").run(pfxId, root);
    const pfxTurns = () => readTurns().filter(t => t.session === 'pfx-thread' && /PFX-(ONE|TWO|THREE)/.test(t.prompt));
    await control({ action: 'user_message', room, text: '@앞부분 PFX-ONE' });
    await until(async () => pfxTurns().length >= 1 && (await state()).members.every(m => !m.busy), 'prefix turn 1');
    await control({ action: 'user_message', room, text: '@앞부분 PFX-TWO' });
    await until(async () => pfxTurns().length >= 2 && (await state()).members.every(m => !m.busy), 'prefix turn 2');
    await control({ action: 'user_message', room, text: '@앞부분 PFX-THREE' });
    await until(async () => pfxTurns().length >= 3 && (await state()).members.every(m => !m.busy), 'prefix turn 3');
    const [pa, pb] = pfxTurns().slice(-2).map(t => t.prompt); // 2번째와 3번째(둘 다 이어가는 세션)를 비교한다
    const first = pfxTurns()[0].prompt; // 첫 턴에는 고정 메모가 통째로 들어간다
    const memoAt = first.indexOf('PINNED-MEMO-LINE'), statusAt = first.indexOf('Room status (priority 1');
    let common = 0; while (common < pa.length && common < pb.length && pa[common] === pb[common]) common++;
    console.log('shared prompt prefix of two consecutive turns in one session: ' + common + ' chars (turn 2 = ' + pa.length + ', turn 1: memo at ' + memoAt + ', status at ' + statusAt + ')');
    assert.ok(memoAt >= 0 && statusAt >= 0 && memoAt < statusAt, 'pinned memo must come before Room status: ' + memoAt + ' < ' + statusAt);
    assert.ok(common > 0, 'consecutive warm turns share a prompt prefix');

    console.log('Passed: session rotation approval, restart persistence, rejection, result.issue rollback, silent turn, WAIT guard, session history restore, and approval race-condition guards.');
  } finally {
    db.close();
    await stopHub();
    await removeTempRoot(root);
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });

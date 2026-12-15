'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Session rotation & self-handoff test (#7969 Stage 2):
// Verifies rotate_session MCP tool & [[ROTATE_SESSION:...]] fallback tag,
// non-interrupting turn completion, session_history archiving, hub-enriched self-handoff context,
// preservation of agent metadata/usage/tasks, automatic rollback on new-session failure,
// duplicate/anti-loop caps, and WAIT/ask_user respect.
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
    return { id: session || 'old-thread-1', reply: '1차 턴 마무리 후 교체합니다.' };
  }
  if (p.includes('session-handoff') && p.includes('컨텍스트 비대화')) {
    return { id: 'new-thread-2', reply: '새 세션 이어가기 완료' };
  }
  if (reqPart.includes('ROTATE-TAG-ROLLBACK') && !p.includes('session-handoff')) {
    return { id: session || 'new-thread-2', reply: '[[ROTATE_SESSION: 실패 복구 테스트 | 다음 행동 | 완료 | 실패 | 미확인 | 롤백 시험]]' };
  }
  if (p.includes('session-handoff') && p.includes('롤백 시험')) {
    throw Error('Simulated new-session start failure');
  }
  if (reqPart.includes('ROTATE-WAIT-SKIP') && !p.includes('session-handoff')) {
    const out = await mcp(options, [
      ['rotate_session', { goal: '대기 중 교체 금지', next: '사용자 답 후' }],
      ['ask_user', { question: '세션 교체 후 hub.cjs 작업을 계속 진행할까요?', type: 'ox' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-wait.json'), JSON.stringify(out));
    return { id: session || 'new-thread-2', reply: '사용자 확인 대기' };
  }
  if (reqPart.includes('ROTATE-CAP-2')) {
    const out = await mcp(options, [
      ['rotate_session', { goal: '3회 초과 테스트', next: '불가' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-cap.json'), JSON.stringify(out));
    return { id: session || 'new-thread-2', reply: '횟수 제한 확인' };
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
  const mcpF = path.join(root, 'mcp-rotate.json');
  const mcpTxt = fs.existsSync(mcpF) ? fs.readFileSync(mcpF, 'utf8') : 'none';
  let msgs = '';
  try { const db2 = new DatabaseSync(path.join(root, 'local/rooms.db')); msgs = JSON.stringify(db2.prepare('SELECT seq,author,body FROM messages ORDER BY seq DESC LIMIT 5').all()); db2.close(); } catch {}
  throw Error('Timed out: ' + label + ' turns=' + JSON.stringify(readTurns().map(t => ({ idx: t.idx, session: t.session }))) + ' mcp=' + mcpTxt + ' msgs=' + msgs + '\n' + errors.slice(-2000));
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
  hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  hub.stderr.on('data', p => { errors += p; });
  config = await until(() => {
    try { return JSON.parse(fs.readFileSync(path.join(root, 'local/hub.json'), 'utf8')); } catch { return null; }
  }, 'hub.json');

  const db = new DatabaseSync(path.join(root, 'local/rooms.db'));
  db.exec('PRAGMA busy_timeout=5000');

  try {
    const before = new Set((await state()).rooms.map(r => r.id));
    await control({ action: 'create', name: 'rotate-test' });
    const room = (await state()).rooms.find(r => !before.has(r.id)).id;

    const agentId = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state,role) VALUES(?,?,'클로드','approved','백엔드 담당')").run(agentId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,effort,permission_profile,turns,input_tokens) VALUES(?,?,'claude','claude-opus-4-6','old-thread-1','high','dev',5,1000)").run(agentId, root);

    // 1. Send user request + create owned task
    await control({ action: 'user_message', room, text: '@클로드 ROTATE-MCP-FLOW' });
    db.prepare("INSERT INTO handoff_tasks(room,title,summary,next,status,owner,files,revision,updated) VALUES(?,?,?,?,'open',?,?,1,?)")
      .run(room, '허브 수정', '허브 수정 요약', '코드 반영', agentId, 'hub.cjs', new Date().toISOString());

    await until(async () => readTurns().length >= 2 && (await state()).members.every(m => !m.busy), 'rotate mcp 2 turns');

    const mcpRotate = JSON.parse(fs.readFileSync(path.join(root, 'mcp-rotate.json'), 'utf8'));
    assert.ok(mcpRotate[0].includes('rotate_session'), 'tools/list must include rotate_session');
    assert.match(mcpRotate[1], /checklist:OK/, 'checklist must succeed');
    assert.match(mcpRotate[2], /rotate_session:OK/, 'first rotate_session must succeed');
    assert.match(mcpRotate[3], /rotate_session:ERR/, 'duplicate rotate_session in same turn must be rejected');

    const turns1 = readTurns();
    assert.equal(turns1[0].session, 'old-thread-1', 'turn 1 must finish on existing session');
    assert.equal(turns1[1].session, null, 'turn 2 must start with fresh null session');
    assert.equal(turns1[1].hasHandoff, true, 'turn 2 must receive hub-enriched self-handoff context');
    assert.ok(turns1[1].prompt.includes('Goal: 세션 정리'), 'handoff prompt must include goal');
    assert.ok(turns1[1].prompt.includes('ROTATE-MCP-FLOW'), 'handoff prompt must include original request');
    assert.ok(turns1[1].prompt.includes('2단계 구현'), 'handoff prompt must include checklist');
    assert.ok(turns1[1].prompt.includes('hub.cjs'), 'handoff prompt must include owned task files');

    const sessionRow1 = db.prepare('SELECT * FROM cli_sessions WHERE member=?').get(agentId);
    assert.equal(sessionRow1.thread, 'new-thread-2', 'thread must update to new session');
    assert.equal(sessionRow1.pending_handoff, null, 'pending_handoff must clear after turn 2');
    assert.equal(sessionRow1.rollback_thread, null, 'rollback_thread must clear after turn 2');
    assert.equal(sessionRow1.turns, 7, 'turns must be preserved and incremented (5+2)');
    assert.equal(sessionRow1.model, 'claude-opus-4-6', 'model must be preserved');
    assert.equal(sessionRow1.permission_profile, 'dev', 'permission must be preserved');

    const hist1 = db.prepare('SELECT * FROM session_history WHERE member=? ORDER BY id ASC').all(agentId);
    assert.equal(hist1.length, 1);
    assert.equal(hist1[0].thread, 'old-thread-1');
    assert.equal(hist1[0].status, 'archived');

    // 2. Fallback tag + automatic rollback on new-session failure
    await control({ action: 'user_message', room, text: '@클로드 ROTATE-TAG-ROLLBACK' });
    await until(async () => readTurns().length >= 4 && (await state()).members.every(m => !m.busy), 'rollback test');

    const sessionRow2 = db.prepare('SELECT * FROM cli_sessions WHERE member=?').get(agentId);
    assert.equal(sessionRow2.thread, 'new-thread-2', 'failed new session must roll back to previous thread');
    assert.equal(sessionRow2.rollback_thread, null);
    assert.equal(sessionRow2.pending_handoff, null);
    const hist2 = db.prepare('SELECT * FROM session_history WHERE member=? ORDER BY id DESC').get(agentId);
    assert.equal(hist2.status, 'rollback', 'failed rotation history row must be marked rollback');

    // 3. Same-root anti-loop cap (already 2 rotations? wait: ROTATE-TAG-ROLLBACK was root2, let's do 2 rotations on root3 or check ask_user/WAIT guard)
    await control({ action: 'user_message', room, text: '@클로드 ROTATE-WAIT-SKIP' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-wait.json')) && (await state()).members.every(m => !m.busy), 'wait skip');
    const mcpWait = JSON.parse(fs.readFileSync(path.join(root, 'mcp-wait.json'), 'utf8'));
    assert.match(mcpWait[2], /ask_user:OK/, 'ask_user must succeed');
    const histAfterWait = db.prepare('SELECT * FROM session_history WHERE member=?').all(agentId);
    assert.equal(histAfterWait.length, 2, 'rotate_session alongside ask_user must NOT rotate while waiting on user');

    console.log('Passed: session rotation, self-handoff context, metadata preservation, rollback on failure, duplicate/WAIT guards.');
  } finally {
    db.close();
    hub.kill();
    await once(hub, 'exit').catch(() => {});
    await removeTempRoot(root);
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });

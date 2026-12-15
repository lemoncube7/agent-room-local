'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Autonomous effort control test (#7969 Stage 1):
// Verifies set_effort MCP tool & [[EFFORT:...]] tag, user min/max bounds, provider support,
// auto_effort toggle, max 2 changes per root, non-interrupting next-turn application,
// tag-only auto-continue, and automatic revert to base effort.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-effort-'));
for (const name of fs.readdirSync(__dirname)) {
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
}
fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), { recursive: true });
for (const dir of ['.codex', 'local', 'home', 'docs/architecture']) fs.mkdirSync(path.join(root, dir), { recursive: true });
fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
fs.writeFileSync(path.join(root, 'local/cli.json'), JSON.stringify({ codex: process.execPath, claude: process.execPath, agy: process.execPath }));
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
  const logFile = path.join(project, 'effort-turns.json');
  const turns = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  const idx = turns.length + 1;
  turns.push({ idx, provider, effort: effort || null, head: p.slice(0, 120) });
  fs.writeFileSync(logFile, JSON.stringify(turns, null, 2));

  if (provider === 'codex' && p.includes('EFFORT-MCP-FLOW') && !p.includes('auto-continue')) {
    const out = await mcp(options, [
      ['set_effort', { effort: 'xhigh', reason: '범위 초과' }],
      ['set_effort', { effort: 'high', reason: '복잡한 디버깅', scope: 'next_turn' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-flow.json'), JSON.stringify(out));
    return { id: session || 't', reply: '1차 턴 완료\\n[[CONTINUE]]' };
  }
  if (provider === 'codex' && p.includes('EFFORT-NEXT-NORMAL')) {
    return { id: session || 't', reply: '기본 강도 복귀 확인' };
  }
  if (provider === 'codex' && p.includes('EFFORT-CAP-TEST')) {
    const out = await mcp(options, [
      ['set_effort', { effort: 'low', reason: '1회' }],
      ['set_effort', { effort: 'high', reason: '2회' }],
      ['set_effort', { effort: 'low', reason: '3회 초과' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-cap.json'), JSON.stringify(out));
    return { id: session || 't', reply: '횟수 제한 확인 완료' };
  }
  if (provider === 'codex' && p.includes('EFFORT-TAG-ONLY') && !p.includes('auto-continue') && !p.includes('추론 강도를 조절해')) {
    return { id: session || 't', reply: '[[EFFORT: low | 단순 요약 | next_turn]]' };
  }
  if (provider === 'agy' && p.includes('EFFORT-AGY-UNSUPPORTED')) {
    const out = await mcp(options, [
      ['set_effort', { effort: 'xhigh', reason: '미지원 테스트' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-agy.json'), JSON.stringify(out));
    return { id: session || 't', reply: 'AGY 제한 확인' };
  }
  if (provider === 'codex' && p.includes('EFFORT-DISABLED')) {
    const out = await mcp(options, [
      ['set_effort', { effort: 'high', reason: '비활성 테스트' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-disabled.json'), JSON.stringify(out));
    return { id: session || 't', reply: '비활성 확인' };
  }
  if (provider === 'codex' && p.includes('EFFORT-RESERVE-WAIT')) {
    const out = await mcp(options, [
      ['set_effort', { effort: 'high', reason: '설정 덮어쓰기·요청 격리 테스트', scope: 'until_done' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-reserve.json'), JSON.stringify(out));
    return { id: session || 't', reply: '대기 예약\\n[[WAIT: 외부 확인 대기]]' };
  }
  if (provider === 'codex' && p.includes('EFFORT-OTHER-ROOT')) {
    return { id: session || 't', reply: '다른 요청 확인' };
  }
  if (provider === 'codex' && p.includes('EFFORT-SPARK-UNSUPPORTED')) {
    const out = await mcp(options, [
      ['set_effort', { effort: 'xhigh', reason: '경량 모델 xhigh 시도' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-spark.json'), JSON.stringify(out));
    return { id: session || 't', reply: '스파크 확인' };
  }
  if (provider === 'claude' && p.includes('EFFORT-HAIKU-UNSUPPORTED')) {
    const out = await mcp(options, [
      ['set_effort', { effort: 'max', reason: '하이쿠 max 시도' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-haiku.json'), JSON.stringify(out));
    return { id: session || 't', reply: '하이쿠 확인' };
  }
  if (provider === 'claude' && p.includes('EFFORT-OPUS-SUPPORTED')) {
    const out = await mcp(options, [
      ['set_effort', { effort: 'max', reason: '오퍼스 max 허용' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-opus.json'), JSON.stringify(out));
    return { id: session || 't', reply: '오퍼스 확인' };
  }
  return { id: session || 't', reply: provider === 'codex' ? '후속 턴 완료' : '[[AGENT_ROOM_NO_REPLY]]' };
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
  throw Error('Timed out: ' + label + '\n' + errors.slice(-2000));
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
const readTurns = () => { const f = path.join(root, 'effort-turns.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).filter(t => t.provider === 'codex') : []; };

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
    await control({ action: 'create', name: 'effort-test' });
    const room = (await state()).rooms.find(r => !before.has(r.id)).id;

    const codexId = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'코덱스','approved')").run(codexId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,effort,permission_profile,auto_effort,effort_min,effort_max) VALUES(?,?,'codex',?,'medium','dev',1,'low','high')").run(codexId, root, 'thread-' + codexId);

    const agyId = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'반중력','approved')").run(agyId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,effort,permission_profile,auto_effort,effort_min,effort_max) VALUES(?,?,'agy',?,'medium','dev',1,'low','max')").run(agyId, root, 'thread-' + agyId);

    // 1. MCP set_effort + bounds + non-interrupting next-turn + auto-revert
    await control({ action: 'user_message', room, text: '@코덱스 EFFORT-MCP-FLOW' });
    await until(async () => readTurns().length >= 2 && (await state()).members.every(m => !m.busy), 'mcp flow 2 turns');

    const mcpFlow = JSON.parse(fs.readFileSync(path.join(root, 'mcp-flow.json'), 'utf8'));
    assert.ok(mcpFlow[0].includes('set_effort'), 'tools/list must include set_effort');
    assert.match(mcpFlow[1], /set_effort:ERR/, 'xhigh must be rejected when effortMax=high');
    assert.match(mcpFlow[2], /set_effort:OK/, 'high within bounds must succeed');

    // Verify auto-revert after next_turn completed
    const s1 = await state();
    const afterRevert = s1.members.find(m => m.id === codexId);
    assert.equal(afterRevert.temp_effort, null, 'temp_effort must auto-revert after next_turn; member=' + JSON.stringify(afterRevert) + ' logs=' + JSON.stringify(s1.effortLogs));

    // 2. Subsequent normal turn must use base effort ('medium')
    await control({ action: 'user_message', room, text: '@코덱스 EFFORT-NEXT-NORMAL' });
    await until(async () => readTurns().length >= 3 && (await state()).members.every(m => !m.busy), 'normal reverted turn');

    // 3. Repeated-change cap (max 2 per root)
    await control({ action: 'user_message', room, text: '@코덱스 EFFORT-CAP-TEST' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-cap.json')) && (await state()).members.every(m => !m.busy), 'cap test');
    const mcpCap = JSON.parse(fs.readFileSync(path.join(root, 'mcp-cap.json'), 'utf8'));
    assert.match(mcpCap[1], /set_effort:OK/);
    assert.match(mcpCap[2], /set_effort:OK/);
    assert.match(mcpCap[3], /set_effort:ERR.*2회/, '3rd change on same root must be rejected');

    // Clear temp_effort from cap test by running one follow-up or resetting via edit_agent
    await control({ action: 'edit_agent', room, participant: codexId, name: '코덱스', provider: 'codex', model: '', effort: 'medium', autoEffort: true, effortMin: 'low', effortMax: 'high', project: root, role: '', permission: 'dev' });

    // 4. Tag-only reply [[EFFORT: ...]] auto-continues on next turn with low effort, then reverts
    await control({ action: 'user_message', room, text: '@코덱스 EFFORT-TAG-ONLY' });
    await until(async () => readTurns().length >= 6 && (await state()).members.every(m => !m.busy), 'tag-only auto-continue');

    // 5. Provider unsupported effort (agy requesting xhigh)
    await control({ action: 'user_message', room, text: '@반중력 EFFORT-AGY-UNSUPPORTED' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-agy.json')) && (await state()).members.every(m => !m.busy), 'agy unsupported');
    const mcpAgy = JSON.parse(fs.readFileSync(path.join(root, 'mcp-agy.json'), 'utf8'));
    assert.match(mcpAgy[1], /set_effort:ERR/, 'agy must reject xhigh');

    // 6. Disabled autoEffort via edit_agent
    await control({ action: 'edit_agent', room, participant: codexId, name: '코덱스', provider: 'codex', model: '', effort: 'medium', autoEffort: false, effortMin: 'low', effortMax: 'high', project: root, role: '', permission: 'dev' });
    await control({ action: 'user_message', room, text: '@코덱스 EFFORT-DISABLED' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-disabled.json')) && (await state()).members.every(m => !m.busy), 'disabled check');
    const mcpDisabled = JSON.parse(fs.readFileSync(path.join(root, 'mcp-disabled.json'), 'utf8'));
    assert.match(mcpDisabled[1], /set_effort:ERR/, 'disabled auto_effort must reject set_effort');

    const turns = readTurns();
    assert.equal(turns[0].effort, 'medium', 'turn 1 must still run at medium; turns=' + JSON.stringify(turns));
    assert.equal(turns[1].effort, 'high', 'turn 2 (continuation) must run at high; turns=' + JSON.stringify(turns));
    assert.equal(turns[2].effort, 'medium', 'turn 3 must revert to medium');
    assert.equal(turns[4].effort, 'high', 'turn after cap test must use cap test temp_effort (high)');
    assert.equal(turns[5].effort, 'low', 'tag-only auto-continue turn must run at low');
    assert.equal(turns[6].effort, 'medium', 'disabled test turn must revert to medium');

    const s = await state();
    assert.ok(Array.isArray(s.effortLogs) && s.effortLogs.length >= 4, 'state.effortLogs must record effort changes');
    const codexMember = s.members.find(m => m.id === codexId);
    assert.equal(codexMember.auto_effort, 0);
    assert.equal(codexMember.effort_min, 'low');
    assert.equal(codexMember.effort_max, 'high');

    // 7. until_done root isolation + user settings override (edit_agent lowering effortMax clears temp_effort)
    await control({ action: 'edit_agent', room, participant: codexId, name: '코덱스', provider: 'codex', model: '', effort: 'medium', autoEffort: true, effortMin: 'low', effortMax: 'high', project: root, role: '', permission: 'dev' });
    await control({ action: 'user_message', room, text: '@코덱스 EFFORT-RESERVE-WAIT' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-reserve.json')) && (await state()).members.every(m => !m.busy), 'reserve until_done');
    const reservedMember = (await state()).members.find(m => m.id === codexId);
    assert.equal(reservedMember.temp_effort, 'high', 'until_done WAIT must keep temp_effort for same root');

    // Different root request must NOT inherit until_done temp_effort
    await control({ action: 'user_message', room, text: '@코덱스 EFFORT-OTHER-ROOT' });
    await until(async () => readTurns().length >= 9 && (await state()).members.every(m => !m.busy), 'other root turn');
    const turnsAfterOther = readTurns();
    assert.equal(turnsAfterOther[8].effort, 'medium', 'unrelated root must run at base effort, not until_done temp_effort');

    // Lowering effortMax below temp_effort via edit_agent must immediately clear temp_effort
    await control({ action: 'edit_agent', room, participant: codexId, name: '코덱스', provider: 'codex', model: '', effort: 'medium', autoEffort: true, effortMin: 'low', effortMax: 'medium', project: root, role: '', permission: 'dev' });
    const afterClamp = (await state()).members.find(m => m.id === codexId);
    assert.equal(afterClamp.temp_effort, null, 'edit_agent lowering effortMax must clear out-of-bounds temp_effort');

    // 8. Per-model effort support differences & effortMin > effortMax rejection
    const cookie = 'agent_room=' + fs.readFileSync(path.join(root, 'local/browser-key'), 'utf8').trim();
    const invRes = await fetch(config.url + '/control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: config.url, Cookie: cookie },
      body: JSON.stringify({ action: 'edit_agent', room, participant: codexId, name: '코덱스', provider: 'codex', model: '', effort: 'medium', autoEffort: true, effortMin: 'high', effortMax: 'low', project: root, role: '', permission: 'dev' })
    });
    assert.equal(invRes.status, 400, 'effortMin > effortMax must be rejected');
    const agyUsage = db.prepare('SELECT effort FROM turn_usage WHERE member=? ORDER BY id DESC LIMIT 1').get(agyId);
    assert.equal(agyUsage?.effort ?? null, null, 'agy ACP turn_usage.effort must stay null');
    await control({ action: 'edit_agent', room, participant: codexId, name: '코덱스', provider: 'codex', model: 'gpt-5.3-codex-spark', effort: 'medium', autoEffort: true, effortMin: 'low', effortMax: 'xhigh', project: root, role: '', permission: 'dev' });
    await control({ action: 'user_message', room, text: '@코덱스 EFFORT-SPARK-UNSUPPORTED' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-spark.json')) && (await state()).members.every(m => !m.busy), 'spark unsupported');
    assert.match(JSON.parse(fs.readFileSync(path.join(root, 'mcp-spark.json'), 'utf8'))[1], /set_effort:ERR/, 'codex-spark must reject xhigh');

    const claudeId = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드','approved')").run(claudeId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,effort,permission_profile,auto_effort,effort_min,effort_max) VALUES(?,?,'claude','claude-haiku-4-5',?,'medium','dev',1,'low','max')").run(claudeId, root, 'thread-' + claudeId);
    await control({ action: 'user_message', room, text: '@클로드 EFFORT-HAIKU-UNSUPPORTED' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-haiku.json')) && (await state()).members.every(m => !m.busy), 'haiku unsupported');
    assert.match(JSON.parse(fs.readFileSync(path.join(root, 'mcp-haiku.json'), 'utf8'))[1], /set_effort:ERR/, 'claude-haiku must reject max');

    await control({ action: 'edit_agent', room, participant: claudeId, name: '클로드', provider: 'claude', model: 'claude-opus-4-6', effort: 'medium', autoEffort: true, effortMin: 'low', effortMax: 'max', project: root, role: '', permission: 'dev' });
    await control({ action: 'user_message', room, text: '@클로드 EFFORT-OPUS-SUPPORTED' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-opus.json')) && (await state()).members.every(m => !m.busy), 'opus supported');
    assert.match(JSON.parse(fs.readFileSync(path.join(root, 'mcp-opus.json'), 'utf8'))[1], /set_effort:OK/, 'claude-opus must allow max');

    console.log('Passed: autonomous effort bounds, per-model check, root isolation, editAgent override, tag auto-continue, and auto-revert.');
  } finally {
    db.close();
    hub.kill();
    await once(hub, 'exit').catch(() => {});
    await removeTempRoot(root);
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });

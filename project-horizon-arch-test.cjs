'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Project horizon, unified ARCHITECTURE.md root, and finished decision filtering test (#8048 Stage 4):
// 1. Room horizon: new room short/long selection, existing room NULL compatibility, short->long->short preserves docs/mode/id/messages.
// 2. resolveArchRoot: parent old-format ARCHITECTURE.md + 1 child repo with docs/architecture -> unified write to child repo;
//    2+ child repos -> ambiguous: true, candidates returned and writes blocked.
// 3. record_decision 완료/대체 -> moved to ## 끝난 것 and excluded from decisionsBlock in subsequent prompts.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-horizon-'));
for (const name of fs.readdirSync(__dirname)) {
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
}
fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), { recursive: true });
for (const dir of ['.codex', 'local', 'home', 'docs/architecture']) fs.mkdirSync(path.join(root, dir), { recursive: true });
fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
fs.writeFileSync(path.join(root, 'local/cli.json'), JSON.stringify({ codex: process.execPath, claude: process.execPath }));
fs.writeFileSync(path.join(root, 'local/settings.json'), JSON.stringify({ agentHosts: false }));

// Project A: short-horizon / long-horizon transition test
const projShort = path.join(root, 'proj-short');
fs.mkdirSync(projShort, { recursive: true });

// Project B: parent has old-format ARCHITECTURE.md, child repo 'app-repo' has formal docs/architecture/
const projUnified = path.join(root, 'proj-unified');
const childRepo = path.join(projUnified, 'app-repo');
fs.mkdirSync(path.join(childRepo, '.git'), { recursive: true });
fs.mkdirSync(path.join(childRepo, 'docs', 'architecture'), { recursive: true });
fs.writeFileSync(path.join(projUnified, 'ARCHITECTURE.md'), '# Legacy Parent Doc\nDo not touch\n');
fs.writeFileSync(path.join(childRepo, 'ARCHITECTURE.md'), '# App Repo Arch\n');
fs.writeFileSync(path.join(childRepo, 'docs', 'architecture', '01-core.md'), '# 01 Core\n');

// Project C: ambiguous 2 child git repos with docs/architecture/
const projAmbig = path.join(root, 'proj-ambig');
for (const sub of ['repo-one', 'repo-two']) {
  fs.mkdirSync(path.join(projAmbig, sub, '.git'), { recursive: true });
  fs.mkdirSync(path.join(projAmbig, sub, 'docs', 'architecture'), { recursive: true });
}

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
  if (p.includes('UNIFIED-ARCH-DECISION')) {
    const out = await mcp(options, [
      ['record_architecture', { area: '01', title: '통일 기록 테스트', summary: '하위 정식 저장소 기록' }],
      ['record_decision', { kind: '예정', title: '나중에 할 기능', reason: '2단계 예정' }],
      ['record_decision', { kind: '보류', title: '대체될 기능', reason: '검토 보류' }],
      ['record_decision', { kind: '완료', title: '나중에 할 기능', reason: '구현 완료' }],
      ['record_decision', { kind: '대체', title: '대체될 기능', reason: '새 방식으로 대체' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-unified.json'), JSON.stringify(out));
    return { id: session || 't1', reply: '통일 기록 완료' };
  }
  if (p.includes('CHECK-DECISIONS-PROMPT')) {
    fs.writeFileSync(path.join(project, 'prompt-after-finish.txt'), p);
    return { id: session || 't1', reply: '프롬프트 확인' };
  }
  if (p.includes('AMBIG-ARCH-TEST')) {
    const out = await mcp(options, [
      ['record_architecture', { area: '01', title: '모호성 차단', summary: '쓰기 보류 확인' }],
      ['record_decision', { kind: '방향', title: '모호 결정', reason: '쓰기 보류' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-ambig.json'), JSON.stringify(out));
    return { id: session || 't2', reply: '모호성 확인' };
  }
  return { id: session || 't', reply: '응답' };
};
`);

const env = { ...process.env, ROOM_PORT: '0', AGENT_ROOM_PROJECT: root, USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home') };
delete env.OneDrive; delete env.OneDriveConsumer; delete env.OneDriveCommercial;
let hub, config, errors = '';

async function until(check, label, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await check();
    if (v) return v;
    await new Promise(r => setTimeout(r, 200));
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

async function main() {
  hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  hub.stderr.on('data', p => { errors += p; });
  config = await until(() => {
    try { return JSON.parse(fs.readFileSync(path.join(root, 'local/hub.json'), 'utf8')); } catch { return null; }
  }, 'hub.json');

  const db = new DatabaseSync(path.join(root, 'local/rooms.db'));
  db.exec('PRAGMA busy_timeout=5000');

  try {
    // 1. Create short-horizon room, existing NULL room, and test short -> long -> short transition
    const cShort = await control({ action: 'create', name: 'short-room', projectHorizon: 'short' });
    const rShortId = cShort.createdRoom;
    const cNull = await control({ action: 'create', name: 'legacy-null-room' });
    const rNullId = cNull.createdRoom;

    const rShort0 = db.prepare('SELECT * FROM rooms WHERE id=?').get(rShortId);
    const rNull0 = db.prepare('SELECT * FROM rooms WHERE id=?').get(rNullId);
    assert.equal(rShort0.project_horizon, 'short');
    assert.equal(rNull0.project_horizon, null);

    await control({ action: 'room_ranking', room: rShortId, project: projShort, workMode: 'dev', mode: 'ranking', enabled: true, provider: 'codex', effort: 'low', projectHorizon: 'short' });
    assert.equal(fs.existsSync(path.join(projShort, 'ARCHITECTURE.md')), false, 'short horizon must not auto-create ARCHITECTURE.md');

    // Switch short -> long: initializes missing ARCHITECTURE.md, preserves room id, work_mode, mode
    await control({ action: 'room_ranking', room: rShortId, workMode: 'dev', mode: 'ranking', enabled: true, provider: 'codex', effort: 'low', projectHorizon: 'long' });
    assert.equal(fs.existsSync(path.join(projShort, 'ARCHITECTURE.md')), true, 'long horizon initializes missing ARCHITECTURE.md');
    fs.writeFileSync(path.join(projShort, 'ARCHITECTURE.md'), '# Custom User Arch\nKeep me!\n');

    // Switch long -> short: preserves existing ARCHITECTURE.md and settings
    await control({ action: 'room_ranking', room: rShortId, workMode: 'dev', mode: 'ranking', enabled: true, provider: 'codex', effort: 'low', projectHorizon: 'short' });
    const rShortAfter = db.prepare('SELECT * FROM rooms WHERE id=?').get(rShortId);
    assert.equal(rShortAfter.id, rShortId);
    assert.equal(rShortAfter.work_mode, 'dev');
    assert.equal(rShortAfter.project_horizon, 'short');
    assert.equal(fs.readFileSync(path.join(projShort, 'ARCHITECTURE.md'), 'utf8'), '# Custom User Arch\nKeep me!\n', 'switching horizon must never overwrite existing docs');

    // 2. Unified child repo recording & finished decision filtering
    const cUni = await control({ action: 'create', name: 'unified-room', projectHorizon: 'long' });
    const rUniId = cUni.createdRoom;
    await control({ action: 'room_ranking', room: rUniId, project: projUnified, mode: 'broadcast', projectHorizon: 'long' });
    const a1 = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드','approved')").run(a1, rUniId);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'claude','opus',?,'dev')").run(a1, projUnified, 't-' + a1);

    const stUni = (await state()).rooms.find(r => r.id === rUniId);
    assert.equal(stUni.arch_preview.ambiguous, false);
    assert.equal(path.resolve(stUni.arch_preview.root), path.resolve(childRepo), 'arch_preview must resolve to single child docs/architecture repo');

    await control({ action: 'user_message', room: rUniId, text: 'UNIFIED-ARCH-DECISION' });
    await until(async () => fs.existsSync(path.join(projUnified, 'mcp-unified.json')) && (await state()).members.every(m => !m.busy), 'unified arch & decisions');

    const mcpUni = JSON.parse(fs.readFileSync(path.join(projUnified, 'mcp-unified.json'), 'utf8'));
    assert.match(mcpUni[0], /^record_architecture:OK /);
    assert.equal(fs.readFileSync(path.join(projUnified, 'ARCHITECTURE.md'), 'utf8'), '# Legacy Parent Doc\nDo not touch\n', 'parent legacy doc must stay untouched');
    assert.match(fs.readFileSync(path.join(childRepo, 'docs', 'architecture', '01-core.md'), 'utf8'), /통일 기록 테스트/);

    const decFile = fs.readFileSync(path.join(childRepo, 'docs', 'architecture', '08-decisions.md'), 'utf8');
    assert.match(decFile, /## 끝난 것/);
    assert.match(decFile, /\[완료\] 나중에 할 기능/);
    assert.match(decFile, /\[대체됨\] 대체될 기능/);

    // Next turn prompt must NOT re-deliver finished/replaced decisions
    await control({ action: 'user_message', room: rUniId, text: 'CHECK-DECISIONS-PROMPT' });
    await until(async () => fs.existsSync(path.join(projUnified, 'prompt-after-finish.txt')) && (await state()).members.every(m => !m.busy), 'prompt after finish');
    const promptText = fs.readFileSync(path.join(projUnified, 'prompt-after-finish.txt'), 'utf8');
    assert.doesNotMatch(promptText, /나중에 할 기능/, 'finished decision must not be re-injected');
    assert.doesNotMatch(promptText, /대체될 기능/, 'replaced decision must not be re-injected');

    // 3. Ambiguous 2+ child repos -> write blocked and candidates returned
    const cAmb = await control({ action: 'create', name: 'ambig-room', projectHorizon: 'long' });
    const rAmbId = cAmb.createdRoom;
    await control({ action: 'room_ranking', room: rAmbId, project: projAmbig, mode: 'broadcast', projectHorizon: 'long' });
    const a2 = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드2','approved')").run(a2, rAmbId);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'claude','opus',?,'dev')").run(a2, projAmbig, 't-' + a2);

    const stAmb = (await state()).rooms.find(r => r.id === rAmbId);
    assert.equal(stAmb.arch_preview.ambiguous, true);
    assert.equal(stAmb.arch_preview.candidates.length, 2);

    await control({ action: 'user_message', room: rAmbId, text: 'AMBIG-ARCH-TEST' });
    await until(async () => fs.existsSync(path.join(projAmbig, 'mcp-ambig.json')) && (await state()).members.every(m => !m.busy), 'ambig arch test');
    const mcpAmb = JSON.parse(fs.readFileSync(path.join(projAmbig, 'mcp-ambig.json'), 'utf8'));
    assert.match(mcpAmb[0], /^record_architecture:ERR .*"ambiguous":true/);
    assert.match(mcpAmb[1], /^record_decision:ERR .*"ambiguous":true/);
    assert.equal(fs.existsSync(path.join(projAmbig, 'ARCHITECTURE.md')), false, 'ambiguous root must not write ARCHITECTURE.md at parent');

    console.log('Passed: project horizon selection/switching, unified arch root & ambiguity guard, and finished decision filtering.');
  } finally {
    hub?.kill();
    try { db?.close(); } catch {}
    await new Promise(r => setTimeout(r, 300));
    await removeTempRoot(root);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

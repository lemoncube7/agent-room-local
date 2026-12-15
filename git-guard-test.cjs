'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Git guard & parallel edit protection test (#8048 Stage 3):
// 1. Reproduces #134 pre-staged foreign file incident -> detects foreignStaged & sets safeToCommit: false without touching files.
// 2. Detects parallel editing conflicts on overlapping files and injects warning into cliTurn prompt.
// 3. Preserves user's unstaged baseline edits and allows safeToCommit: true when only planned files are staged.
// 4. Calls `check_git_scope` MCP tool via bridge.cjs during an agent turn.
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { gitSnapshot, parseFileScope, detectParallelConflicts, checkCommitScope } = require('./git-guard.cjs');

// --- Unit tests on an isolated temporary git repository ---
const unitRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-gitguard-unit-'));
const ugit = (...args) => execFileSync('git', args, { cwd: unitRepo, windowsHide: true, encoding: 'utf8' });
ugit('init');
ugit('config', 'user.email', 'test@example.com');
ugit('config', 'user.name', 'Test');
fs.writeFileSync(path.join(unitRepo, 'peer-work.js'), 'const peer = 1;\n');
fs.writeFileSync(path.join(unitRepo, 'my-feature.js'), 'const mine = 1;\n');
fs.writeFileSync(path.join(unitRepo, 'user-notes.txt'), 'note 1\n');
ugit('add', '.');
ugit('commit', '-m', 'init');

// 1. #134 pre-staged foreign file + user unstaged edit baseline
fs.writeFileSync(path.join(unitRepo, 'peer-work.js'), 'const peer = 2;\n');
ugit('add', 'peer-work.js');
fs.writeFileSync(path.join(unitRepo, 'user-notes.txt'), 'note 1\nuser local draft\n');
const baseline1 = gitSnapshot(unitRepo);
assert.deepEqual(baseline1.staged, ['peer-work.js']);
assert.deepEqual(baseline1.unstaged, ['user-notes.txt']);

// Agent now edits & stages its own file while peer-work.js was already staged
fs.writeFileSync(path.join(unitRepo, 'my-feature.js'), 'const mine = 2;\n');
ugit('add', 'my-feature.js');
const scope1 = checkCommitScope({
  project: unitRepo,
  plannedFiles: 'my-feature.js',
  baseline: baseline1,
  peerTasks: [],
  currentMember: 'agent-a'
});
assert.equal(scope1.safeToCommit, false, 'pre-staged foreign file must block safeToCommit');
assert.equal(scope1.foreignStaged.length, 1);
assert.equal(scope1.foreignStaged[0].file, 'peer-work.js');
assert.equal(scope1.foreignStaged[0].reason, 'baseline_staged');
assert.equal(scope1.baselinePreserved, true);
assert.match(scope1.warning || '', /peer-work\.js/);
assert.equal(fs.readFileSync(path.join(unitRepo, 'user-notes.txt'), 'utf8'), 'note 1\nuser local draft\n');

// 2. Unit check for detectParallelConflicts
const unitConflicts = detectParallelConflicts([
  { id: 10, owner: 'agent-b', owner_name: '동료B', status: 'open', files: './src/shared.js, other.js' },
  { id: 11, owner: 'agent-c', owner_name: '동료C', status: 'verifying', files: 'src' },
  { id: 12, owner: 'agent-d', owner_name: '완료D', status: 'done', files: 'src/shared.js' },
  { id: 13, owner: 'agent-a', owner_name: '나A', status: 'open', files: 'src/shared.js' }
], 'agent-a', parseFileScope('src/shared.js'));
assert.equal(unitConflicts.length, 2);
assert.deepEqual(unitConflicts.map(c => c.taskId).sort(), [10, 11]);

// 3. Normal scoped commit with user unstaged edit preserved -> safeToCommit: true
ugit('reset', 'HEAD', '--', 'peer-work.js');
ugit('checkout', '--', 'peer-work.js');
const baseline2 = { head: baseline1.head, staged: [], unstaged: ['user-notes.txt'] };
const scope2 = checkCommitScope({
  project: unitRepo,
  plannedFiles: 'my-feature.js',
  baseline: baseline2,
  peerTasks: [],
  currentMember: 'agent-a'
});
assert.equal(scope2.safeToCommit, true, 'only planned file staged must be safeToCommit');
assert.deepEqual(scope2.foreignStaged, []);
assert.deepEqual(scope2.outOfScopeStaged, []);
assert.equal(scope2.baselinePreserved, true);
assert.equal(fs.readFileSync(path.join(unitRepo, 'user-notes.txt'), 'utf8'), 'note 1\nuser local draft\n');

// --- Integration test with hub.cjs, handoff.cjs, bridge.cjs ---
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-gitguard-e2e-'));
for (const name of fs.readdirSync(__dirname)) {
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
}
fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), { recursive: true });
for (const dir of ['.codex', 'local', 'home', 'docs/architecture', 'proj']) fs.mkdirSync(path.join(root, dir), { recursive: true });
fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
fs.writeFileSync(path.join(root, 'local/cli.json'), JSON.stringify({ codex: process.execPath, claude: process.execPath }));
fs.writeFileSync(path.join(root, 'local/settings.json'), JSON.stringify({ agentHosts: false }));

const proj = path.join(root, 'proj');
const pgit = (...args) => execFileSync('git', args, { cwd: proj, windowsHide: true, encoding: 'utf8' });
pgit('init');
pgit('config', 'user.email', 'test@example.com');
pgit('config', 'user.name', 'Test');
fs.writeFileSync(path.join(proj, 'shared-module.js'), 'exports.x = 1;\n');
fs.writeFileSync(path.join(proj, 'peer-only.js'), 'exports.p = 1;\n');
pgit('add', '.');
pgit('commit', '-m', 'init');

// Pre-stage peer-only.js before task creation so handoff_tasks.baseline_json captures it
fs.writeFileSync(path.join(proj, 'peer-only.js'), 'exports.p = 2;\n');
pgit('add', 'peer-only.js');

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
  if (provider === 'claude' && p.includes('SCOPE-CHECK-TURN')) {
    fs.writeFileSync(path.join(project, 'prompt-seen.txt'), p);
    const out = await mcp(options, [['check_git_scope', {}]]);
    fs.writeFileSync(path.join(project, 'mcp-scope.json'), JSON.stringify(out));
    return { id: session || 't1', reply: '범위 확인 완료' };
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
    const before = new Set((await state()).rooms.map(r => r.id));
    await control({ action: 'create', name: 'git-guard-room' });
    const room = (await state()).rooms.find(r => !before.has(r.id)).id;

    const claudeId = randomUUID(), codexId = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드','approved')").run(claudeId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'claude','opus',?,'dev')").run(claudeId, proj, 't-' + claudeId);
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'코덱스','approved')").run(codexId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'codex','gpt-5.3-codex',?,'dev')").run(codexId, proj, 't-' + codexId);

    // Create two overlapping tasks: one for 클로드 (with baseline_json captured), one for 코덱스 on shared-module.js
    await control({ action: 'handoff_create', room, title: '내 작업', next: 'shared-module 수정', target: claudeId, files: 'shared-module.js', doneWhen: '완료' });
    await control({ action: 'handoff_create', room, title: '동료 작업', next: 'shared-module 병렬 작업', target: codexId, files: 'shared-module.js', doneWhen: '완료' });

    const myTask = db.prepare("SELECT * FROM handoff_tasks WHERE room=? AND owner=?").get(room, claudeId);
    assert.ok(myTask.baseline_json, 'handoff_create must capture baseline_json');
    const parsedBase = JSON.parse(myTask.baseline_json);
    assert.deepEqual(parsedBase.staged, ['peer-only.js']);

    // Stage my file too (shared-module.js) while peer-only.js is still staged
    fs.writeFileSync(path.join(proj, 'shared-module.js'), 'exports.x = 2;\n');
    pgit('add', 'shared-module.js');

    await control({ action: 'user_message', room, text: '@클로드 SCOPE-CHECK-TURN' });
    await until(async () => fs.existsSync(path.join(proj, 'mcp-scope.json')) && (await state()).members.every(m => !m.busy), 'scope check turn');

    const promptSeen = fs.readFileSync(path.join(proj, 'prompt-seen.txt'), 'utf8');
    assert.match(promptSeen, /병렬 편집 충돌 경고/, 'cliTurn must warn about parallel file overlap');
    assert.match(promptSeen, /코덱스.*shared-module\.js/, 'conflict warning must name peer and file');

    const mcpOut = JSON.parse(fs.readFileSync(path.join(proj, 'mcp-scope.json'), 'utf8'));
    assert.match(mcpOut[0], /^check_git_scope:OK /);
    const scopeRes = JSON.parse(mcpOut[0].slice('check_git_scope:OK '.length));
    assert.equal(scopeRes.ok, true);
    assert.equal(scopeRes.safeToCommit, false, 'check_git_scope must block commit when foreign staged file is present');
    assert.equal(scopeRes.foreignStaged[0].file, 'peer-only.js');
    assert.equal(scopeRes.overlappingPeers.length, 1);
    assert.equal(scopeRes.overlappingPeers[0].ownerName, '코덱스');
    assert.equal(scopeRes.baselinePreserved, true);

    console.log('Passed: git-guard #134 baseline protection, parallel edit warning, unstaged preservation, and check_git_scope MCP.');
  } finally {
    hub?.kill();
    try { db?.close(); } catch {}
    await new Promise(r => setTimeout(r, 300));
    await removeTempRoot(unitRepo);
    await removeTempRoot(root);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

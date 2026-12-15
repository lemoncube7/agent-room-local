'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { removeTempRoot } = require('./temp-cleanup.cjs');
const { computeVerifyFingerprint, createVerifyCache, formatCompactWorkSummary } = require('./verify-cache.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-vcache-'));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

try {
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, 'app.cjs'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(root, 'app-test.cjs'), 'console.log("Passed: ok");\n');
  git('add', '.');
  git('commit', '-m', 'init');

  const db = new DatabaseSync(':memory:');
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const cache = createVerifyCache({ db, one, all, run });

  const now = Date.now();
  // 1. Miss before recording
  const miss = cache.lookup({ project: root, testCmd: 'node app-test.cjs', testFile: 'app-test.cjs', watchFiles: ['app.cjs'], now });
  assert.equal(miss.hit, false);
  assert.equal(miss.reusable, false);

  // 2. Record passing run -> hit & reusable on identical state
  const rec = cache.record({
    project: root, testCmd: 'node app-test.cjs', testFile: 'app-test.cjs', watchFiles: ['app.cjs'],
    exitCode: 0, passMarker: 'Passed: ok', actor: '수소 4', room: 'r1', now
  });
  assert.equal(rec.dirty, false);

  const hit = cache.lookup({ project: root, testCmd: 'node app-test.cjs', testFile: 'app-test.cjs', watchFiles: ['app.cjs'], now: now + 5000 });
  assert.equal(hit.hit, true);
  assert.equal(hit.reusable, true);

  // 3. High-impact flag adds independent review note; finalRelease forces fresh run
  const hi = cache.lookup({ project: root, testCmd: 'node app-test.cjs', testFile: 'app-test.cjs', watchFiles: ['app.cjs'], highImpact: true, now: now + 5000 });
  assert.equal(hi.reusable, true);
  assert.match(hi.independentReviewNote, /독립 재확인/);

  const fin = cache.lookup({ project: root, testCmd: 'node app-test.cjs', testFile: 'app-test.cjs', watchFiles: ['app.cjs'], finalRelease: true, now: now + 5000 });
  assert.equal(fin.hit, true);
  assert.equal(fin.reusable, false);
  assert.equal(fin.reason, 'final_release_requires_fresh_run');

  // 4. Expired TTL -> not reusable
  const exp = cache.lookup({ project: root, testCmd: 'node app-test.cjs', testFile: 'app-test.cjs', watchFiles: ['app.cjs'], ttlMs: 1000, now: now + 5000 });
  assert.equal(exp.reusable, false);
  assert.equal(exp.reason, 'expired');

  // 5. Editing watched file invalidates fingerprint immediately
  fs.writeFileSync(path.join(root, 'app.cjs'), 'module.exports = 2;\n');
  const afterEdit = cache.lookup({ project: root, testCmd: 'node app-test.cjs', testFile: 'app-test.cjs', watchFiles: ['app.cjs'], now: now + 6000 });
  assert.equal(afterEdit.hit, false);
  assert.equal(afterEdit.dirty, true);
  assert.notEqual(afterEdit.fingerprint, rec.fingerprint);

  // 6. Failed run is never reusable
  cache.record({
    project: root, testCmd: 'node app-test.cjs', testFile: 'app-test.cjs', watchFiles: ['app.cjs'],
    exitCode: 1, passMarker: '', logPath: 'local/fail.log', actor: '하이쿠 5.5', room: 'r1', now: now + 7000
  });
  const failLookup = cache.lookup({ project: root, testCmd: 'node app-test.cjs', testFile: 'app-test.cjs', watchFiles: ['app.cjs'], now: now + 8000 });
  assert.equal(failLookup.hit, true);
  assert.equal(failLookup.reusable, false);
  assert.equal(failLookup.reason, 'last_failed');

  // 7. Compact internal handoff summary
  const summary = formatCompactWorkSummary({
    taskId: 141, status: '구현 완료', commit: 'b501f7b123456',
    changedFiles: ['hub.cjs', 'cross-review-test.cjs', 'docs/architecture/03-agents-tags-coordination.md'],
    testsPassed: ['cross-review-test', 'doc-sync-test'], unverified: ['실제 ACP 환경'],
    nextStep: '독립 검토', detailSeq: 8138
  });
  assert.match(summary, /작업 #141/);
  assert.match(summary, /커밋: b501f7b12345/);
  assert.match(summary, /시험: 통과 2건/);
  assert.match(summary, /미검증: 실제 ACP 환경/);
  assert.match(summary, /read_room seq 8138/);

  db.close();
  console.log('Passed: verify-cache fingerprint invalidation, TTL/final-release guards, failure non-reuse, and compact work summary.');
} finally {
  removeTempRoot(root);
}

// 8. End-to-end MCP verification_cache + byTaskType recommendation check
async function testMcpAndTaskTypes() {
  const { randomUUID } = require('node:crypto');
  const { spawn } = require('node:child_process');
  const { modelEfficiency, recommendModels } = require('./work-insights.cjs');

  // Verify byTaskType + sampleSufficient + userSelectionPriority on in-memory DB
  const mdb = new DatabaseSync(':memory:');
  mdb.exec(`
    CREATE TABLE messages(seq INTEGER PRIMARY KEY, room TEXT, author TEXT, body TEXT, retracted INTEGER DEFAULT 0, created TEXT);
    CREATE TABLE work_units(seq INTEGER, room TEXT, created TEXT, closed_at TEXT, review TEXT);
    CREATE TABLE turn_usage(id INTEGER PRIMARY KEY, room TEXT, root INTEGER, message INTEGER, strategy TEXT, phase TEXT, provider TEXT, model TEXT, input INTEGER, cached INTEGER, output INTEGER, recorded_at TEXT, member TEXT, effort TEXT, ok INTEGER, duration_ms INTEGER, code TEXT, cache_creation INTEGER, uncached_input INTEGER, usage_source TEXT, tool_stats TEXT);
    INSERT INTO messages VALUES (1,'r1','human:r1','코딩: hub.cjs 구현해 줘',0,'2026-12-16T00:00:00Z');
  `);
  for (let i = 0; i < 6; i++) {
    mdb.prepare("INSERT INTO turn_usage(room,root,message,strategy,phase,provider,model,input,cached,output,recorded_at,ok,duration_ms,uncached_input) VALUES('r1',1,1,'ranking','execution','claude','sonnet',1000,500,200,'2026-12-16T00:01:00Z',1,2000,500)").run();
  }
  mdb.prepare("INSERT INTO turn_usage(room,root,message,strategy,phase,provider,model,input,cached,output,recorded_at,ok,duration_ms,uncached_input) VALUES('r1',1,1,'ranking','review','codex','gpt-6.2',800,200,100,'2026-12-16T00:02:00Z',1,1500,600)").run();
  const eff = modelEfficiency(mdb, 'r1');
  const sonnet = eff.find(m => m.model === 'sonnet');
  assert.equal(sonnet.byTaskType.coding.turns, 6);
  assert.equal(sonnet.byTaskType.coding.sampleSufficient, true);
  const rec = recommendModels(eff);
  assert.equal(rec.userSelectionPriority, true);
  assert.equal(rec.byTaskType.coding.status, 'ready');
  assert.equal(rec.byTaskType.coding.model, 'sonnet');
  assert.equal(rec.byTaskType.review.status, 'insufficient_sample', 'review has <5 turns so must defer');
  mdb.close();

  // E2E hub + bridge.cjs room tool verification_cache
  const hubRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-vcache-mcp-'));
  for (const name of fs.readdirSync(__dirname)) {
    if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name))
      fs.copyFileSync(path.join(__dirname, name), path.join(hubRoot, name));
  }
  fs.cpSync(path.join(__dirname, 'remote-site'), path.join(hubRoot, 'remote-site'), { recursive: true });
  for (const dir of ['.codex', 'local', 'home', 'docs/architecture']) fs.mkdirSync(path.join(hubRoot, dir), { recursive: true });
  fs.writeFileSync(path.join(hubRoot, '.codex/config.toml'), '');
  fs.writeFileSync(path.join(hubRoot, 'local/cli.json'), JSON.stringify({ codex: process.execPath, claude: process.execPath }));
  fs.writeFileSync(path.join(hubRoot, 'local/settings.json'), JSON.stringify({ agentHosts: false }));
  fs.writeFileSync(path.join(hubRoot, 'managed-codex.cjs'), `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
exports.diagnoseCliFailure = () => ({ cliCode: 'cli_error' });
exports.discoverModels = async () => [];
exports.cliCommand = () => null;
exports.sumUsage = () => {};
exports.parseCodex = () => ({ usage: { turns: 1, inputTokens: 0, outputTokens: 0, costUsd: 0 } });
exports.recordToolStat = () => {};
function mcp(options, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [options.roomBridge, 'room'], {
      env: { ...process.env, AGENT_ROOM_TURN: options.roomToolToken },
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true
    });
    let buf = '', id = 0; const waiting = new Map(), out = [];
    child.stdout.on('data', c => { buf += c; for (let i = buf.indexOf('\\n'); i >= 0; i = buf.indexOf('\\n')) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) { const m = JSON.parse(l); waiting.get(m.id)?.(m); } } });
    const rpc = (method, params) => new Promise(r => { const n = ++id; waiting.set(n, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\\n'); });
    (async () => {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mock', version: '1' } });
      for (const [name, args] of calls) {
        const r = await rpc('tools/call', { name, arguments: args });
        out.push(name + ':' + (r.result.isError ? 'ERR ' : 'OK ') + r.result.content[0].text);
      }
      child.stdin.end(); resolve(out);
    })().catch(reject);
  });
}
exports.runCodex = async (project, prompt, session, provider, model, effort, options = {}) => {
  if (String(prompt).includes('VCACHE-MCP-TEST')) {
    const out = await mcp(options, [
      ['verification_cache', { op: 'record', test_cmd: 'node sample-test.cjs', exit_code: 0, pass_marker: 'Passed: sample' }],
      ['verification_cache', { op: 'lookup', test_cmd: 'node sample-test.cjs', high_impact: true }],
      ['verification_cache', { op: 'lookup', test_cmd: 'node sample-test.cjs', final_release: true }],
      ['verification_cache', { op: 'list' }]
    ]);
    fs.writeFileSync(path.join(project, 'vcache-mcp.json'), JSON.stringify(out));
    return { id: session || 't1', reply: '검증 캐시 MCP 확인' };
  }
  return { id: session || 't', reply: '응답' };
};
`);
  const env = { ...process.env, ROOM_PORT: '0', AGENT_ROOM_PROJECT: hubRoot, USERPROFILE: path.join(hubRoot, 'home'), HOME: path.join(hubRoot, 'home') };
  delete env.OneDrive; delete env.OneDriveConsumer; delete env.OneDriveCommercial;
  const hub = spawn(process.execPath, [path.join(hubRoot, 'hub.cjs')], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let errs = ''; hub.stderr.on('data', p => { errs += p; });
  try {
    const deadline = Date.now() + 25000;
    let cfg = null;
    while (Date.now() < deadline && !cfg) {
      try { cfg = JSON.parse(fs.readFileSync(path.join(hubRoot, 'local/hub.json'), 'utf8')); } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(cfg, 'hub.json failed: ' + errs);
    const cookie = 'agent_room=' + fs.readFileSync(path.join(hubRoot, 'local/browser-key'), 'utf8').trim();
    const post = body => fetch(cfg.url + '/control', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: cfg.url, Cookie: cookie }, body: JSON.stringify(body) }).then(r => r.json());
    const created = await post({ action: 'create', name: 'vcache-room' });
    const room = created.createdRoom;
    const db2 = new DatabaseSync(path.join(hubRoot, 'local/rooms.db'));
    const mid = randomUUID();
    db2.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드','approved')").run(mid, room);
    db2.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'claude','sonnet',?,'dev')").run(mid, hubRoot, 't-' + mid);
    db2.close();
    await post({ action: 'user_message', room, text: 'VCACHE-MCP-TEST' });
    while (Date.now() < deadline && !fs.existsSync(path.join(hubRoot, 'vcache-mcp.json'))) {
      await new Promise(r => setTimeout(r, 150));
    }
    const out = JSON.parse(fs.readFileSync(path.join(hubRoot, 'vcache-mcp.json'), 'utf8'));
    assert.match(out[0], /^verification_cache:OK /);
    assert.match(out[1], /"reusable":true.*독립 재확인/);
    assert.match(out[2], /"reusable":false.*"final_release_requires_fresh_run"/);
    assert.match(out[3], /"entries":\[/);
    console.log('Passed: verification_cache MCP & byTaskType recommendations.');
  } finally {
    hub.kill();
    await new Promise(r => setTimeout(r, 300));
    await removeTempRoot(hubRoot);
  }
}

testMcpAndTaskTypes().catch(err => { console.error(err); process.exit(1); });

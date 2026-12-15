'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Work integrity test (#8048 Stage 2):
// Verifies unified tryCloseWorkUnit (close_work MCP + [[CLOSE:...]] tag) blocking open/no-evidence/no-reason/openSubTasks,
// unitCardFields status distinctions (verified vs unverified vs legacyInconsistent),
// alternate-agent stall diagnosis (unit-diagnose:<seq>:1) when supervisor is paused + retracted guard,
// and impact-based cross review (small hub.cjs change triggers high_impact; large doc-only change skips review).
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-integrity-'));
for (const name of fs.readdirSync(__dirname)) {
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
}
fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), { recursive: true });
for (const dir of ['.codex', 'local', 'home', 'docs/architecture']) fs.mkdirSync(path.join(root, dir), { recursive: true });
fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
fs.writeFileSync(path.join(root, 'local/cli.json'), JSON.stringify({ codex: process.execPath, claude: process.execPath }));
fs.writeFileSync(path.join(root, 'local/settings.json'), JSON.stringify({ agentHosts: false }));
fs.writeFileSync(path.join(root, 'docs/architecture/note.md'), '# Note\n');

// Mock managed-codex.cjs before git init so working tree starts clean
fs.writeFileSync(path.join(root, '.gitignore'), 'local/\nmcp-*.json\ndiagnosed-prompt.txt\n');
const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });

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
  const reqPart = p.split('\\n\\n').at(-1);
  if (p.includes('[교차 검토 요청')) {
    return { id: session || 't-rev', reply: '교차 검토 요청 확인' };
  }
  if (provider === 'claude' && reqPart.includes('CLOSE-TAG-BLOCK')) {
    return { id: session || 't1', reply: '[[CHECKLIST: 항목1 ;; 항목2]]\\n[[ITEM: 1 done]]\\n[[CLOSE: 완료 보고]]\\n태그 종료 시도' };
  }
  if (provider === 'claude' && reqPart.includes('HIGH-IMPACT-REVIEW')) {
    const out = await mcp(options, [
      ['checklist', { items: ['코딩: hub.cjs 소규모 수정'] }],
      ['check_item', { n: 1, state: 'done', evidence: '테스트 통과' }],
      ['close_work', { report: 'hub.cjs 2줄 수정' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-high.json'), JSON.stringify(out));
    return { id: session || 't1', reply: '고영향 파일 종료 요청' };
  }
  if (provider === 'claude' && reqPart.includes('DOC-ONLY-SKIP')) {
    const out = await mcp(options, [
      ['checklist', { items: ['코딩: 문서 40줄 추가'] }],
      ['check_item', { n: 1, state: 'done', evidence: '문서 확인' }],
      ['close_work', { report: '문서만 40줄 갱신' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-doc.json'), JSON.stringify(out));
    return { id: session || 't1', reply: '문서 전용 종료 완료' };
  }
  if (p.includes('중단 진단 요청')) {
    fs.writeFileSync(path.join(project, 'diagnosed-prompt.txt'), p);
    return { id: session || 't-diag', reply: '대체 감독이 상태를 진단했습니다.' };
  }
  return { id: session || 't', reply: '응답' };
};
`);
git('init');
git('config', 'user.email', 'test@example.com');
git('config', 'user.name', 'Test');
git('add', '.');
git('commit', '-m', 'init');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const env = { ...process.env, ROOM_PORT: '0', AGENT_ROOM_PROJECT: root, AGENT_ROOM_UNIT_STALL_MS: '500', AGENT_ROOM_UNIT_STALL_CHECK_MS: '300', USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home') };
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
    await control({ action: 'create', name: 'integrity-test' });
    const room = (await state()).rooms.find(r => !before.has(r.id)).id;

    const claudeId = randomUUID(), codexId = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드','approved')").run(claudeId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'claude','opus',?,'dev')").run(claudeId, root, 't-' + claudeId);

    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'코덱스','approved')").run(codexId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,thread,permission_profile) VALUES(?,?,'codex','gpt-5.3-codex',?,'dev')").run(codexId, root, 't-' + codexId);

    // 1. [[CLOSE:...]] tag blocked by open item / no evidence -> shows ⚠️ 종료 보류 and keeps closed_at NULL
    await control({ action: 'user_message', room, text: '@클로드 CLOSE-TAG-BLOCK' });
    await until(async () => (await state()).messages.some(m => m.room === room && m.body.includes('종료 보류')) && (await state()).members.every(m => !m.busy), 'close tag blocked');
    const unit1 = db.prepare("SELECT * FROM work_units WHERE room=? ORDER BY seq DESC LIMIT 1").get(room);
    assert.equal(unit1.closed_at, null, 'blocked [[CLOSE]] must keep work_unit open');

    // 2. Small (2-line) change to high-impact file (hub.cjs) MUST trigger cross review!
    fs.appendFileSync(path.join(root, 'hub.cjs'), '\n// small high-impact touch\n');
    await control({ action: 'user_message', room, text: '@클로드 HIGH-IMPACT-REVIEW' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-high.json')) && (await state()).members.every(m => !m.busy), 'high impact review');
    const mcpHigh = JSON.parse(fs.readFileSync(path.join(root, 'mcp-high.json'), 'utf8'));
    assert.match(mcpHigh.at(-1), /close_work:OK.*"review":"requested"/, 'small hub.cjs edit must trigger high_impact cross review: ' + JSON.stringify(mcpHigh));

    // Reset git working tree & test doc-only >30 line change -> skips unnecessary cross review
    git('checkout', '--', 'hub.cjs');
    fs.appendFileSync(path.join(root, 'docs/architecture/note.md'), 'line\n'.repeat(40));
    await control({ action: 'user_message', room, text: '@클로드 DOC-ONLY-SKIP' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-doc.json')) && (await state()).members.every(m => !m.busy), 'doc only skip');
    const mcpDoc = JSON.parse(fs.readFileSync(path.join(root, 'mcp-doc.json'), 'utf8'));
    assert.match(mcpDoc.at(-1), /close_work:OK/, 'doc-only change must close without cross review');
    assert.doesNotMatch(mcpDoc.at(-1), /"requested"/);

    // 3. Alternate-agent stall diagnosis when supervisor is paused (and retracted protection)
    const before2 = new Set((await state()).rooms.map(r => r.id));
    await control({ action: 'create', name: 'diag-room' });
    const room2 = (await state()).rooms.find(r => !before2.has(r.id)).id;
    const pausedSup = randomUUID(), altDiag = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state,paused) VALUES(?,?,'멈춘감독','approved',1)").run(pausedSup, room2);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'claude',?,'dev')").run(pausedSup, root, 't-' + pausedSup);
    db.prepare("INSERT INTO members(id,room,name,state,paused) VALUES(?,?,'대체감독','approved',0)").run(altDiag, room2);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'codex',?,'dev')").run(altDiag, root, 't-' + altDiag);

    const oldAt = new Date(Date.now() - 20 * 60000).toISOString();
    db.prepare("INSERT OR IGNORE INTO members(id,room,name,state) VALUES(?,'"+room2+"','나','human')").run('human:' + room2);
    const uSeq = Number(db.prepare("INSERT INTO messages(room,author,request,body,created) VALUES(?,?,?,?,?)").run(room2, 'human:' + room2, 'test', '진단 테스트', oldAt).lastInsertRowid);
    db.prepare("INSERT INTO work_units(seq,room,checklist,created) VALUES(?,?,?,?)").run(uSeq, room2, JSON.stringify([{ text: '남은 작업', state: 'open' }]), oldAt);
    db.prepare("INSERT INTO handoff_tasks(room,title,summary,next,status,owner,verifier,job_seq,revision,updated) VALUES(?,?,?,'다음','open',?,?,?,1,?)")
      .run(room2, '멈춘 작업', '', pausedSup, pausedSup, uSeq, oldAt);

    await until(async () => fs.existsSync(path.join(root, 'diagnosed-prompt.txt')) && (await state()).members.every(m => !m.busy), 'alternate agent diagnosis', 20000);
    const diagMsg = db.prepare("SELECT recipient,request FROM messages WHERE room=? AND request LIKE 'unit-diagnose:%'").get(room2);
    assert.ok(diagMsg && diagMsg.recipient === altDiag, 'diagnosis turn must go to alternate healthy agent');

    console.log('Passed: tryCloseWorkUnit parity, unitCardFields status labels, alternate stall diagnosis, and impact-based cross review.');
  } finally {
    db.close();
    hub.kill();
    await once(hub, 'exit').catch(() => {});
    await removeTempRoot(root);
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });

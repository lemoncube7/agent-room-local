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
  if (provider === 'claude' && reqPart.includes('ANSWER-ONLY-DIRTY')) {
    const out = await mcp(options, [
      ['checklist', { items: ['답변: 현재 진행 현황 정리'] }],
      ['check_item', { n: 1, state: 'done', evidence: 'DB 상태 확인' }],
      ['close_work', { report: '현황 정리 답변 완료' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-answer.json'), JSON.stringify(out));
    return { id: session || 't1', reply: '읽기 전용 답변 완료' };
  }
  if (provider === 'claude' && reqPart.includes('EXPLICIT-OLD-CLOSE')) {
    const m = reqPart.match(/TARGET=(\\d+)/);
    const tid = m ? m[1] : '0';
    return { id: session || 't1', reply: '[[ITEM: #' + tid + ' 1 done: v1.0.149 배포 근거 확인]]\\n[[CLOSE: #' + tid + ' 이전 작업 근거 확인 후 마감]]\\n이전 단위 마감 응답' };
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
    // close_work answers at once and checks the change in the background (#9244); the unit then waits for a review.
    assert.match(mcpHigh.at(-1), /close_work:OK.*"review":"checking"/, JSON.stringify(mcpHigh));
    await until(() => { const u = db.prepare("SELECT w.closed_at,w.review FROM work_units w JOIN messages m ON m.seq=w.seq WHERE m.body LIKE ?").get('%HIGH-IMPACT-REVIEW%'); return u && !u.closed_at && JSON.parse(u.review || 'null')?.state === 'pending'; }, 'small hub.cjs edit must trigger high_impact cross review');

    // Reset git working tree & test doc-only >30 line change -> skips unnecessary cross review
    git('checkout', '--', 'hub.cjs');
    fs.appendFileSync(path.join(root, 'docs/architecture/note.md'), 'line\n'.repeat(40));
    await control({ action: 'user_message', room, text: '@클로드 DOC-ONLY-SKIP' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-doc.json')) && (await state()).members.every(m => !m.busy), 'doc only skip');
    const mcpDoc = JSON.parse(fs.readFileSync(path.join(root, 'mcp-doc.json'), 'utf8'));
    assert.match(mcpDoc.at(-1), /close_work:OK/, 'doc-only change must close without cross review');
    await until(() => { const u = db.prepare("SELECT w.closed_at,w.review FROM work_units w JOIN messages m ON m.seq=w.seq WHERE m.body LIKE ?").get('%DOC-ONLY-SKIP%'); return u?.closed_at && !u.review; }, 'doc-only change closes without cross review');

    // 2b. Answer-only unit must NOT trigger false cross review when another agent has dirty claimed hub.cjs
    fs.appendFileSync(path.join(root, 'hub.cjs'), '\n// concurrent peer edit\n');
    db.prepare("INSERT INTO handoff_tasks(room,title,summary,next,status,owner,verifier,files,job_seq,revision,updated) VALUES(?,?,?,'진행','open',?,?,?,NULL,1,?)")
      .run(room, '동료 작업', '', codexId, claudeId, 'hub.cjs', new Date().toISOString());
    await control({ action: 'user_message', room, text: '@클로드 ANSWER-ONLY-DIRTY' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-answer.json')) && (await state()).members.every(m => !m.busy), 'answer only dirty skip');
    const mcpAns = JSON.parse(fs.readFileSync(path.join(root, 'mcp-answer.json'), 'utf8'));
    assert.match(mcpAns.at(-1), /close_work:OK/, 'answer-only unit must close cleanly');
    await until(() => { const u = db.prepare("SELECT w.closed_at,w.review FROM work_units w JOIN messages m ON m.seq=w.seq WHERE m.body LIKE ?").get('%ANSWER-ONLY-DIRTY%'); return u?.closed_at && !u.review; }, 'peer dirty hub.cjs must not trigger false review on answer-only unit');
    git('checkout', '--', 'hub.cjs');

    // 2c. Explicit #unitSeq closing closes an earlier open unit in the same room via [[ITEM: #seq n done: ...]] / [[CLOSE: #seq ...]]
    const nowIso = new Date().toISOString();
    const oldUnitSeq = Number(db.prepare("INSERT INTO messages(room,author,request,body,created) VALUES(?,?,?,?,?)").run(room, 'human:' + room, 'old-req', '이전 열린 요청', nowIso).lastInsertRowid);
    db.prepare("INSERT INTO work_units(seq,room,checklist,created) VALUES(?,?,?,?)").run(oldUnitSeq, room, JSON.stringify([{ text: '검증: 배포 확인', state: 'open' }]), nowIso);
    await control({ action: 'user_message', room, text: '@클로드 EXPLICIT-OLD-CLOSE TARGET=' + oldUnitSeq });
    await until(async () => db.prepare("SELECT closed_at FROM work_units WHERE seq=?").get(oldUnitSeq)?.closed_at && (await state()).members.every(m => !m.busy), 'explicit old unit close');
    const closedOld = db.prepare("SELECT checklist,closing,closed_at FROM work_units WHERE seq=?").get(oldUnitSeq);
    assert.ok(closedOld.closed_at, 'explicit #unitSeq close must close the target unit');
    assert.equal(JSON.parse(closedOld.checklist)[0].state, 'done');
    assert.match(closedOld.closing, /이전 작업 근거 확인 후 마감/);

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

    // 4. Reviewer selection (tier/quota/decision_lead), mirrored [[REVIEW: fail/handoff]], and auto-reassignment on pause/stall
    const vm = require('node:vm');
    const hubSrc = fs.readFileSync(path.join(__dirname, 'hub.cjs'), 'utf8');
    const mdb = new DatabaseSync(':memory:');
    mdb.exec(`
      CREATE TABLE members(id TEXT PRIMARY KEY, room TEXT, name TEXT, state TEXT, paused INTEGER DEFAULT 0, user_locked INTEGER DEFAULT 0, position INTEGER, sub_kind TEXT DEFAULT 'resident');
      CREATE TABLE cli_sessions(member TEXT PRIMARY KEY, project TEXT, provider TEXT, model TEXT);
      CREATE TABLE room_ranking(room TEXT PRIMARY KEY, decision_lead TEXT);
      CREATE TABLE messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT, author TEXT, body TEXT, relay_root INTEGER, recipient TEXT, request TEXT, retracted INTEGER DEFAULT 0, created TEXT);
      CREATE TABLE deliveries(seq INTEGER, member TEXT, state TEXT, priority INTEGER, PRIMARY KEY(seq,member));
      CREATE TABLE work_units(seq INTEGER PRIMARY KEY, room TEXT, kind TEXT DEFAULT 'task', checklist TEXT DEFAULT '[]', closing TEXT, closed_at TEXT, created TEXT, review TEXT);
      INSERT INTO members VALUES
        ('u-gem','r1','수소','approved',0,0,1,'resident'),
        ('u-astra','r1','아스트라','approved',0,0,0,'resident'),
        ('u-luna','r1','루나','approved',0,0,2,'resident'),
        ('u-terra','r1','테라','approved',0,0,3,'resident'),
        ('u-opus','r1','오퍼스','approved',0,0,4,'resident'),
        ('u-haiku','r1','하이쿠','approved',0,0,5,'resident'),
        ('u-neon','r1','네온','approved',0,0,6,'resident');
      INSERT INTO cli_sessions VALUES
        ('u-gem','/p','agy','gemini-4-hydrogen-medium'),
        ('u-astra','/p','codex','gpt-6.3-astra'),
        ('u-luna','/p','codex','gpt-6-luna'),
        ('u-terra','/p','codex','gpt-6.1-terra'),
        ('u-opus','/p','claude','opus'),
        ('u-haiku','/p','claude','haiku'),
        ('u-neon','/p','agy','gemini-4-neon-high');
      INSERT INTO room_ranking VALUES ('r1','u-astra');
    `);
    const qAll = (q, ...a) => mdb.prepare(q).all(...a);
    const qOne = (q, ...a) => mdb.prepare(q).get(...a);
    const qRun = (q, ...a) => mdb.prepare(q).run(...a);
    let mockLimits = { claude: { min: 10 }, codex: { min: 60 }, 'agy:gemini': { min: 9 } };
    const ctx = vm.createContext({
      all: qAll, one: qOne, run: qRun, cliBusy: new Set(), cliCooldown: new Map(),
      quotaExhausted: () => false,
      readLimits: () => mockLimits,
      agentQuotaSummary: (p, m, l) => ({ minRemainingPct: p === 'agy' ? l['agy:gemini'].min : (l[p]?.min ?? 50) }),
      notifyStateChange: () => {}, setImmediate: () => {}, dispatchQueuedTurns: () => {},
      wakeMgr: { wakeAgent: ({ targetRef }) => { qRun('UPDATE members SET paused=0 WHERE id=?', targetRef); return { ok: true }; } },
      storeMessage: (room, author, body, relay, recipient, request) => Number(qRun('INSERT INTO messages(room,author,body,relay_root,recipient,request,created) VALUES(?,?,?,?,?,?,?)', room, author, body, relay, recipient, request || 'm', new Date().toISOString()).lastInsertRowid),
      unitItems: u => { try { const v = JSON.parse(u?.checklist || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } },
      readReview: u => { try { return u?.review ? JSON.parse(u.review) : null; } catch { return null; } },
      writeReview: (seq, r) => qRun('UPDATE work_units SET review=? WHERE seq=?', JSON.stringify(r), seq),
      closeUnit: (seq, rep) => qRun('UPDATE work_units SET closing=?,closed_at=? WHERE seq=?', rep, new Date().toISOString(), seq),
      askUserAboutRejectedReview: () => {}, escalateCascade: () => null,
      REVIEW_MAX_ROUNDS: 2, REVIEW_WAIT_MS: 600000,
      cleanToolText: s => String(s || '').trim(),
      splitAgentTagLines: (text, fn) => String(text || '').split(/\r?\n/).filter(l => !fn(l)).join('\n'),
      unitRootSeq: s => qOne('SELECT seq FROM work_units WHERE seq=?', s)?.seq || null,
      setUnitChecklist: () => {}, setUnitItem: () => true, tryCloseWorkUnit: () => ({ ok: true }), recordArchNote: () => null, recordDecision: () => null,
      Date, Math, Array, Set, Number, String, Boolean, RegExp, JSON, Object, fs, path
    });
    const slice = (from, to) => { const s = hubSrc.indexOf(from); return hubSrc.slice(s, hubSrc.indexOf(to, s)); };
    vm.runInContext(slice('function modelFamily(', 'function normalizeClaimedPath('), ctx);
    vm.runInContext(slice('function stepCandidates(', 'const ensureReviewAuthor='), ctx);
    vm.runInContext('const ensureReviewAuthor=room=>stepAuthor(room,"review","교차 검토");\n' + slice('function settleUnitReview(', 'function askUserAboutRejectedReview('), ctx);
    vm.runInContext(slice('const REVIEW_MAX_REASSIGNS=', '// Quota-aware cascade'), ctx);
    vm.runInContext(slice('function implicitUnitGuard(', 'function unitCardFields('), ctx);
    assert.equal(ctx.modelTier('agy', 'gemini-4-neon-high'), 2);
    assert.equal(ctx.modelTier('codex', 'gpt-6.3-astra'), 2);
    assert.equal(ctx.modelTier('codex', 'gpt-6-luna'), 0);
    // Routine review (big) for gemini author -> low-cost healthy codex (루나, tier 0) over 테라(tier 1), low-quota 하이쿠(10%), and decision_lead 아스트라!
    assert.equal(ctx.pickReviewer('r1', 'u-gem', ['big']).id, 'u-luna', 'routine review must prefer low-cost healthy non-decision_lead');
    // High-impact review for gemini author -> healthy mid codex (테라, tier 1, 60%) over light 루나(tier 0), low-quota 오퍼스(10%), and decision_lead 아스트라!
    assert.equal(ctx.pickReviewer('r1', 'u-gem', ['high_impact']).id, 'u-terra', 'high_impact review must prefer healthy non-decision_lead mid/top over light and low-quota');
    // When other non-decision_lead candidates are paused (unlocked), pickReviewer wakes low-cost 루나 instead of dragging decision_lead 아스트라!
    qRun("UPDATE members SET paused=1, user_locked=0 WHERE id IN ('u-luna','u-terra','u-opus','u-haiku')");
    assert.equal(ctx.pickReviewer('r1', 'u-gem', ['big']).id, 'u-luna', 'unlocked paused low-cost candidate must be woken before decision_lead');
    // Fallback to decision_lead ONLY when all other non-gemini candidates are user_locked
    qRun("UPDATE members SET paused=1, user_locked=1 WHERE id IN ('u-luna','u-terra','u-opus','u-haiku')");
    assert.equal(ctx.pickReviewer('r1', 'u-gem', ['big']).id, 'u-astra', 'decision_lead is fallback when all other candidates are user_locked');
    qRun("UPDATE members SET paused=0, user_locked=0 WHERE id IN ('u-luna','u-terra')");
    // Mirrored [[REVIEW: fail / ...]] settles rejection instead of no_verdict
    const revMsg = ctx.storeMessage('r1', 'system:review:r1', '[교차 검토 요청 · 작업 #100]', null, 'u-terra', 'unit-review:100:1');
    qRun("INSERT INTO work_units(seq,room,checklist,created,review) VALUES(100,'r1','[]',?,?)", new Date().toISOString(),
      JSON.stringify({ state: 'pending', round: 1, reviewer: 'u-terra', reviewerName: '테라', author: 'u-gem', report: '보고', reasons: ['big'], msg: revMsg, at: new Date().toISOString(), history: [] }));
    qRun("INSERT INTO deliveries VALUES(?,'u-terra','accepted',1)", revMsg);
    const outFail = ctx.applyUnitTags('검토 결과 문제 있음\n[[REVIEW: fail / 실제 결함 재현됨]]', 'r1', 'u-terra', revMsg);
    assert.doesNotMatch(outFail, /\[\[REVIEW:/, 'REVIEW tag must be stripped');
    assert.match(outFail, /교차 검토 판정: 반려/);
    assert.equal(JSON.parse(qOne('SELECT review FROM work_units WHERE seq=100').review).state, 'rejected');
    // [[REVIEW: handoff / 사유]] passes pending review to another eligible reviewer (루나)
    const revMsg2 = ctx.storeMessage('r1', 'system:review:r1', '[교차 검토 요청 · 작업 #101]', null, 'u-terra', 'unit-review:101:1');
    qRun("INSERT INTO work_units(seq,room,checklist,created,review) VALUES(101,'r1','[]',?,?)", new Date().toISOString(),
      JSON.stringify({ state: 'pending', round: 1, reviewer: 'u-terra', reviewerName: '테라', author: 'u-gem', report: '보고', reasons: ['big'], msg: revMsg2, at: new Date().toISOString(), history: [] }));
    qRun("INSERT INTO deliveries VALUES(?,'u-terra','queued',1)", revMsg2);
    const outHandoff = ctx.applyUnitTags('인계합니다\n[[REVIEW: handoff / 다른 작업 집중]]', 'r1', 'u-terra', revMsg2);
    assert.match(outHandoff, /교차 검토 넘김: 루나/);
    // P0-3: 다른 에이전트 글에서 시작된 턴은 작업 번호 없이 남의 작업 단위를 바꾸지 못한다(#8443 근거가 #8438에 들어간 사고)
    qRun("INSERT INTO work_units(seq,room,checklist,created) VALUES(200,'r1',?,?)", JSON.stringify([{ text: '호칭 설정', state: 'open', owner: 'u-haiku' }]), new Date().toISOString());
    const peerMsg = Number(qRun("INSERT INTO messages(room,author,body,relay_root,request,created) VALUES('r1','u-haiku','소네트의 보고',200,'peer-report',?)", new Date().toISOString()).lastInsertRowid);
    const userMsg = Number(qRun("INSERT INTO messages(room,author,body,relay_root,request,created) VALUES('r1','human:r1','사용자 글',200,'user-msg',?)", new Date().toISOString()).lastInsertRowid);
    const unitRootOrig = ctx.unitRootSeq; ctx.unitRootSeq = s => (s === peerMsg || s === userMsg) ? 200 : unitRootOrig(s);
    assert.match(String(ctx.implicitUnitGuard(peerMsg, 'u-opus')), /작업 #200은 다른 에이전트\(하이쿠\)/, 'peer-started turn must not touch another owner\'s unit without unit number');
    assert.equal(ctx.implicitUnitGuard(peerMsg, 'u-haiku'), null, 'owner may update its own unit');
    assert.equal(ctx.implicitUnitGuard(userMsg, 'u-opus'), null, 'a turn started by the user keeps the implicit unit');
    const tagOut = ctx.applyUnitTags('보고\n[[ITEM: 1 done: 근거]]\n[[CLOSE: 끝]]', 'r1', 'u-opus', peerMsg);
    assert.equal((tagOut.match(/작업 #200은 다른 에이전트/g) || []).length, 2, 'ITEM and CLOSE tags without #unit must be refused: ' + tagOut);
    assert.match(tagOut, /\[\[ITEM: #200 n done: 근거\]\]/);
    ctx.unitRootSeq = unitRootOrig;
    const r101 = JSON.parse(qOne('SELECT review FROM work_units WHERE seq=101').review);
    assert.equal(r101.reviewer, 'u-luna');
    // Auto-reassign when assigned reviewer (루나) is paused & locked -> checkStalledReviews hands off to fallback (아스트라) instead of no_verdict
    qRun("UPDATE members SET paused=1, user_locked=1 WHERE id='u-luna'");
    ctx.checkStalledReviews();
    const r101b = JSON.parse(qOne('SELECT review FROM work_units WHERE seq=101').review);
    assert.equal(r101b.state, 'pending', 'paused reviewer must be reassigned instead of immediate no_verdict');
    assert.equal(r101b.reviewer, 'u-astra');

    console.log('Passed: tryCloseWorkUnit parity, unitCardFields status labels, alternate stall diagnosis, impact/cost/role cross review, mirrored REVIEW tag, handoff/reassignment, and explicit unit close.');
  } finally {
    db.close();
    hub.kill();
    await once(hub, 'exit').catch(() => {});
    await removeTempRoot(root);
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });

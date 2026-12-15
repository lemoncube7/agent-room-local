'use strict';
// Prompt & context optimization regression test (#8155 item 4):
// Verifies log head/tail summarization, repeated memo/policy/unit/peer-task dedup on same-session turns,
// guaranteed full re-read pointers (read_messages/read_room full:true, handoff_list), tool diagnostics,
// and measurable prompt-size reduction without dropping open requirements.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeTempRoot } = require('./temp-cleanup.cjs');
const {
  clipCommandLog,
  compactPeerTask,
  compactUnitBody,
  compactUnitChecklist
} = require('./context-clip.cjs');
const { toolUsageDiagnostics } = require('./work-insights.cjs');

// 1. Verbose command log summarization keeps head, tail, omitted line count, and full-read pointer
const logLines = Array.from({ length: 120 }, (_, i) => `line-${i + 1}: ` + 'x'.repeat(55));
logLines[119] = 'FAIL: assertion mismatch at hub.cjs:1234';
const bigLog = logLines.join('\n');
const clippedLog = clipCommandLog(bigLog, { headLines: 8, tailLines: 10, maxChars: 1400, logRef: 'local/test.log' });
assert.ok(clippedLog.length < bigLog.length * 0.35, `expected major log reduction, got ${clippedLog.length}/${bigLog.length}`);
assert.ok(clippedLog.includes('line-1:'), 'head line preserved');
assert.ok(clippedLog.includes('FAIL: assertion mismatch at hub.cjs:1234'), 'tail failure line preserved');
assert.ok(clippedLog.includes('102줄 생략'), 'omitted line count shown');
assert.ok(clippedLog.includes('원문 전체 보기: local/test.log'), 'explicit log re-read pointer preserved');

const clippedSeqLog = clipCommandLog(bigLog, { headLines: 6, tailLines: 8, maxChars: 800, seq: 901 });
assert.ok(clippedSeqLog.includes('read_messages {"seq":901,"full":true}'), 'seq re-read pointer preserved');

// 2. Peer task compaction drops verbose next/doneWhen walls
const peerTask = {
  id: 144,
  title: '사용량 계측 모듈 리팩터링 및 대시보드 반영',
  status: 'open',
  owner_name: '수소 4',
  files: 'a.cjs, b.cjs, c.cjs, d.cjs, e.cjs',
  next: '매우 긴 다음 행동 지시문 '.repeat(30),
  done_when: '매우 긴 완료 조건 '.repeat(25)
};
const fullPeerJson = JSON.stringify(peerTask);
const compactPeer = compactPeerTask(peerTask);
assert.ok(compactPeer.length < fullPeerJson.length * 0.25, 'peer task compacted dramatically');
assert.ok(compactPeer.includes('#144') && compactPeer.includes('수소 4') && compactPeer.includes('(+2)'));

// 3. Same-unit request & checklist compaction keeps open items and full-read pointer
const longReq = '사용량 최적화 6건과 설정 UI를 모두 구현하고 전후 비교를 측정해 주세요. '.repeat(25);
const firstUnitBody = compactUnitBody(longReq, 8155, false);
const repeatUnitBody = compactUnitBody(longReq, 8155, true);
assert.equal(firstUnitBody, longReq);
assert.ok(repeatUnitBody.length < firstUnitBody.length * 0.35, 'same-unit request compacted');
assert.ok(repeatUnitBody.includes('read_room {"seq":8155,"full":true}'), 'full re-read pointer preserved');

const items = [
  { text: '1단계 계측 완료 항목', state: 'done' },
  { text: '2단계 배정 완료 항목', state: 'done' },
  { text: '3단계 검증 완료 항목', state: 'done' },
  { text: '4단계 미완료 핵심 항목', state: 'open' },
  { text: '5단계 제외 항목', state: 'dropped', reason: '범위 외' }
];
const fullChecklist = compactUnitChecklist(items, new Map(), false);
const repeatChecklist = compactUnitChecklist(items, new Map(), true);
assert.ok(repeatChecklist.includes('완료 3건(#1,#2,#3)'));
assert.ok(repeatChecklist.includes('4.[open] 4단계 미완료 핵심 항목'));
assert.ok(repeatChecklist.includes('5.[dropped: 범위 외] 5단계 제외 항목'));
assert.ok(repeatChecklist.length < fullChecklist.length, 'completed checklist items compacted');

// 4. Tool usage diagnostics detects repeated reads & verbose command outputs with source:'estimated'
const diag = toolUsageDiagnostics([
  { tool: 'Read', calls: 9, errors: 0, inputChars: 400, outputChars: 24000, estTokens: 6100 },
  { tool: 'Bash', calls: 3, errors: 0, inputChars: 300, outputChars: 22000, estTokens: 5575 },
  { tool: 'Edit', calls: 4, errors: 0, inputChars: 800, outputChars: 400, estTokens: 300 }
]);
assert.equal(diag.source, 'estimated');
assert.equal(diag.hasHotspots, true);
assert.equal(diag.repeatedReadHotspots.length, 1);
assert.equal(diag.verboseOutputHotspots.length, 1);
assert.equal(diag.repeatedReadHotspots[0].source, 'estimated');
assert.equal(diag.verboseOutputHotspots[0].source, 'estimated');

// 5. E2E hub prompt dedup + read_messages log summary & full:true intact recovery
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-opt-'));
for (const name of fs.readdirSync(__dirname)) {
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name)) {
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
  }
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
      for (const [name, args] of calls) {
        const r = await rpc('tools/call', { name, arguments: args });
        out.push(JSON.parse(r.result.content[0].text));
      }
      child.stdin.end();
      resolve(out);
    })().catch(reject);
  });
}
exports.runCodex = async (project, prompt, session, provider, model, effort, options = {}) => {
  const p = String(prompt);
  const logFile = path.join(project, 'opt-turns.json');
  const turns = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  turns.push({ idx: turns.length + 1, session: session || null, len: p.length, prompt: p });
  fs.writeFileSync(logFile, JSON.stringify(turns, null, 2));
  if (p.includes('OPT-TURN-1')) {
    return {
      id: 'opt-thread-1',
      reply: '[[CHECKLIST: 완료1 ;; 완료2 ;; 남은 핵심 작업]]\\n[[ITEM: 1 done: 검증1]]\\n[[ITEM: 2 done: 검증2]]\\n1차 완료\\n[[CONTINUE]]'
    };
  }
  if (p.includes('read_room_check_seq:')) {
    const seq = Number(p.match(/read_room_check_seq:(\\d+)/)[1]);
    const res = await mcp(options, [
      ['read_room', { seq, full: false }],
      ['read_room', { seq, full: true }]
    ]);
    fs.writeFileSync(path.join(project, 'read-room-res.json'), JSON.stringify(res));
    return { id: session || 'opt-thread-1', reply: '원문 재조회 검증 완료' };
  }
  return { id: session || 'opt-thread-1', reply: '2차 완료' };
};
`);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const env = { ...process.env, ROOM_PORT: '0', AGENT_ROOM_PROJECT: root, USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home') };
delete env.OneDrive; delete env.OneDriveConsumer; delete env.OneDriveCommercial;

async function main() {
  const hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let errors = '';
  hub.stderr.on('data', c => { errors += c; });
  const until = async (fn, label, ms = 25000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(150); }
    throw Error('Timed out: ' + label + '\n' + errors.slice(-1500));
  };
  try {
    const cfg = await until(() => {
      try { return JSON.parse(fs.readFileSync(path.join(root, 'local/hub.json'), 'utf8')); } catch { return null; }
    }, 'hub.json');
    const control = async body => {
      const cookie = 'agent_room=' + fs.readFileSync(path.join(root, 'local/browser-key'), 'utf8').trim();
      const r = await fetch(cfg.url + '/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: cfg.url },
        body: JSON.stringify(body)
      });
      return r.json();
    };
    const created = await control({ action: 'create', name: 'Opt Room' });
    const room = created.createdRoom;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(root, 'local/rooms.db'));
    const now = new Date().toISOString();
    const workerId = 'opt-worker-a', peerId = 'opt-peer-b';
    db.prepare('UPDATE rooms SET memo=? WHERE id=?').run('공유 규칙 메모: ' + '항상 검증 후 보고하고 기존 수정 보호할 것. '.repeat(20), room);
    db.prepare("INSERT INTO members(id,room,name,state,role,paused) VALUES(?,?,'WorkerA','approved','코더',0)").run(workerId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,permission_profile) VALUES(?,?,'codex','gpt-test','dev')").run(workerId, root);
    db.prepare("INSERT INTO members(id,room,name,state,role,paused) VALUES(?,?,'PeerB','approved','리뷰어',1)").run(peerId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,model,permission_profile) VALUES(?,?,'claude','claude-sonnet','dev')").run(peerId, root);
    // Seed a peer open task with long next/doneWhen
    db.prepare("INSERT INTO handoff_tasks(room,title,summary,next,status,owner,files,done_when,revision,updated) VALUES(?,?,?,?,?,?,?,?,1,?)")
      .run(room, '동료 장기 작업', '동료 작업 요약', '장문 다음 지시 '.repeat(35), 'open', peerId, 'f1.cjs, f2.cjs, f3.cjs, f4.cjs', '장문 완료 기준 '.repeat(25), now);
    const bigMsg = Array.from({ length: 40 }, (_, i) => `step-${i + 1}: ` + 'log-output-data '.repeat(4)).join('\n') + '\nEND_MARKER_INTACT_999';
    const bigIns = db.prepare("INSERT INTO messages(room,author,body,created,request) VALUES(?,?,?,?,?)")
      .run(room, 'human:' + room, bigMsg, now, 'seed-big-log');
    const bigSeq = Number(bigIns.lastInsertRowid);
    db.close();

    // Trigger OPT-TURN-1 with a long request; WorkerA emits checklist + 2 done + [[CONTINUE]] -> Turn 2 on same session/unit
    const longUserReq = '@WorkerA OPT-TURN-1 ' + '중복 프롬프트 절감과 원문 재조회 보장을 모두 구현해 주세요. '.repeat(20);
    await control({ action: 'user_message', room, text: longUserReq });
    const turns = await until(() => {
      const f = path.join(root, 'opt-turns.json');
      if (!fs.existsSync(f)) return null;
      const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
      return arr.length >= 2 ? arr : null;
    }, '2 turns completed');

    assert.ok(turns[1].len < turns[0].len * 0.75, `expected turn 2 prompt shrink: turn1=${turns[0].len}, turn2=${turns[1].len}`);
    assert.ok(turns[0].prompt.includes('Peers (상세: handoff_list):'), 'peer task compacted with handoff_list pointer');
    assert.ok(!turns[0].prompt.includes('장문 다음 지시 장문 다음 지시'), 'verbose peer next wall omitted');
    assert.ok(turns[1].prompt.includes('Pinned room memo unchanged (see earlier turn).'), 'unchanged memo deduped on same session');
    assert.ok(turns[1].prompt.includes('완료 2건(#1,#2)'), 'completed checklist items summarized on repeat turn');
    assert.ok(turns[1].prompt.includes('3.[open] 남은 핵심 작업'), 'open checklist item kept in full');
    assert.ok(turns[1].prompt.includes('full":true'), 'same-unit full re-read pointer present');

    // Trigger read_room check (full:false summary vs full:true intact log)
    await control({ action: 'user_message', room, text: '@WorkerA read_room_check_seq:' + bigSeq });
    const rr = await until(() => {
      const f = path.join(root, 'read-room-res.json');
      return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
    }, 'read_room results');
    const clippedBody = rr[0].messages[0].body;
    const fullBody = rr[1].messages[0].body;
    assert.ok(clippedBody.includes('step-1:'), 'summary keeps head');
    assert.ok(clippedBody.includes('END_MARKER_INTACT_999'), 'summary keeps tail');
    assert.ok(clippedBody.includes(`read_messages {"seq":${bigSeq},"full":true}`), 'summary keeps re-read pointer');
    assert.equal(fullBody, bigMsg, 'full:true returns 100% intact original message');

    const pctSaved = Math.round((1 - turns[1].len / turns[0].len) * 100);
    console.log(`Passed: prompt optimization (turn1=${turns[0].len}c -> turn2=${turns[1].len}c, -${pctSaved}%, log head/tail + full:true intact, tool diagnostics).`);
  } finally {
    hub.kill();
    await once(hub, 'exit').catch(() => {});
    removeTempRoot(root);
  }
}

main().catch(err => { console.error(err); process.exit(1); });

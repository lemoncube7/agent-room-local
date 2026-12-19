'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Role separation & call_agent/delegate distinction test (#8048 Stage 1):
// Verifies exec_supervisor / decision_lead persistence, dual-role & unset compatibility,
// room duplication preserving mapped roles, ranking judge prompt role annotations & routing,
// delegate permissions (subagent, exec_supervisor peer delegation, independent_peer refusal + alternatives,
// duplicate call_agent/delegate guard), unitSupervisor priority for exec_supervisor, and remote sync.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-role-sep-'));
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
  if (options.rank) {
    fs.writeFileSync(path.join(project, 'judge-prompt.txt'), p);
    const pickSup = !p.includes('@수소');
    return {
      id: 'judge',
      reply: JSON.stringify({
        ranks: [
          { name: '네온', rank: pickSup ? 1 : 0, instruction: '' },
          { name: '아스트라', rank: 0, instruction: '' },
          { name: '수소', rank: pickSup ? 0 : 1, instruction: '' },
          { name: '수소보조', rank: 0, instruction: '' }
        ],
        coordinate: false, coordinateMode: 'work', opinionsFirst: false, direct: [], wrapUp: false, workItems: []
      })
    };
  }
  const reqPart = p.split('\\n\\n').at(-1);
  // The static role policy is sent once per session; a later turn in the same session gets the short prompt by design.
  // Keep every exec-supervisor prompt so the role check does not depend on which turn came first under load (v1.0.157).
  if (/(?:You are |Display name:)"네온"/.test(p)) fs.appendFileSync(path.join(project, 'sup-prompts-all.txt'), p + '\\n----\\n');
  // Under load another member's turn can see the same request; only the addressed member's turn records the result (v1.0.157).
  if (reqPart.includes('ROLE-SUP-DELEGATE') && /(?:You are |Display name:)"네온"/.test(p)) {
    fs.writeFileSync(path.join(project, 'sup-prompt.txt'), p);
    const out = await mcp(options, [
      ['delegate', { name: '수소', task: '구현 진행', files: 'hub.cjs', done_when: '테스트 통과' }],
      ['delegate', { name: '수소', task: '중복 위임', files: 'hub.cjs', done_when: '테스트 통과' }],
      ['call_agent', { name: '수소', mode: 'call' }],
      ['call_agent', { name: '수소', mode: 'call' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-sup.json'), JSON.stringify(out));
    return { id: session || 't-sup', reply: '감독 위임 완료' };
  }
  if (reqPart.includes('ROLE-PEER-DELEGATE') && /(?:You are |Display name:)"수소"/.test(p)) {
    const out = await mcp(options, [
      ['delegate', { name: '네온', task: '권한 없는 위임' }],
      ['delegate', { name: '수소보조', task: '서브에이전트 작업', files: 'a.cjs', done_when: 'ok' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-peer.json'), JSON.stringify(out));
    return { id: session || 't-worker', reply: '동료 위임 거부 확인' };
  }
  if (p.includes('작업 #') && p.includes('이어가기')) {
    // Keep the FIRST resume prompt of each unit (resumed-by-<seq>.txt). A unit is resumed up to twice and the second, compact
    // prompt omits the static role policy by design, so the last-writer-wins file made this test fail under load (#143).
    const resumedSeq = (p.match(/작업 #(\\d+) 이어가기/) || [])[1] || 'x';
    try { fs.writeFileSync(path.join(project, 'resumed-by-' + resumedSeq + '.txt'), p, { flag: 'wx' }); } catch {}
    return { id: session || 't-resumed', reply: '중단 작업 이어받기 완료' };
  }
  return { id: session || 't', reply: '[[AGENT_ROOM_NO_REPLY]]' };
};
`);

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
    await control({ action: 'create', name: 'role-sep-test' });
    const room = (await state()).rooms.find(r => !before.has(r.id)).id;

    const supId = randomUUID(), decId = randomUUID(), workerId = randomUUID(), subId = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'네온','approved')").run(supId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'claude',?,'dev')").run(supId, root, 't-' + supId);

    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'아스트라','approved')").run(decId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'codex',?,'dev')").run(decId, root, 't-' + decId);

    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'수소','approved')").run(workerId, room);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'claude',?,'dev')").run(workerId, root, 't-' + workerId);

    db.prepare("INSERT INTO members(id,room,name,state,parent,sub_kind) VALUES(?,?,'수소보조','approved',?,'resident')").run(subId, room, workerId);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'claude',?,'dev')").run(subId, root, 't-' + subId);

    // 1. Save distinct roles + dual role + unset compatibility + duplicate room
    await control({ action: 'room_ranking', room, mode: 'ranking', enabled: true, execSupervisor: supId, decisionLead: decId });
    let rCfg = (await state()).ranking.find(r => r.room === room);
    assert.equal(rCfg.exec_supervisor, supId);
    assert.equal(rCfg.decision_lead, decId);

    // Remote control updating room_ranking roles
    const rcRes = await fetch(config.url + '/tool', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'remote_control', room, control: 'room_ranking', execSupervisor: supId, decisionLead: supId })
    });
    assert.equal(rcRes.status, 200);
    assert.equal((await state()).ranking.find(r => r.room === room).decision_lead, supId, 'dual role must be allowed');

    // Restore distinct roles and test room duplication
    await control({ action: 'room_ranking', room, mode: 'ranking', enabled: true, execSupervisor: supId, decisionLead: decId });
    const dupRes = await control({ action: 'prepare_room', source: room, name: 'role-sep-copy' });
    const dupRank = (await state()).ranking.find(r => r.room === dupRes.createdRoom);
    assert.ok(dupRank.exec_supervisor && dupRank.exec_supervisor !== supId, 'duplicate room must map exec_supervisor to cloned member');
    assert.ok(dupRank.decision_lead && dupRank.decision_lead !== decId, 'duplicate room must map decision_lead to cloned member');

    // 2. Ranking prompt includes roomRole & role separation rules; routine message routes to exec_supervisor
    await control({ action: 'user_message', room, text: 'ROLE-SUP-DELEGATE 일반 작업 배정해 줘' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-sup.json')) && (await state()).members.every(m => !m.busy), 'sup delegate');

    const judgePrompt = fs.readFileSync(path.join(root, 'judge-prompt.txt'), 'utf8');
    assert.match(judgePrompt, /roomRole: exec-supervisor/);
    assert.match(judgePrompt, /roomRole: decision-lead/);
    assert.match(judgePrompt, /Role separation \(exec-supervisor vs decision-lead\)/);

    const supPrompt = fs.readFileSync(path.join(root, 'sup-prompts-all.txt'), 'utf8');
    assert.match(supPrompt, /You are the exec-supervisor/);
    assert.match(supPrompt, /수소 .* · peer/);
    assert.match(supPrompt, /아스트라 .* · peer · decision-lead/);

    const mcpSup = JSON.parse(fs.readFileSync(path.join(root, 'mcp-sup.json'), 'utf8'));
    assert.match(mcpSup[0], /delegate:OK/, 'exec_supervisor must be allowed to delegate to approved peer');
    assert.match(mcpSup[1], /"duplicate":true/, 'duplicate delegate in same turn must be prevented');
    assert.match(mcpSup[2], /call_agent:OK/);
    assert.match(mcpSup[3], /"duplicate":true/, 'duplicate call_agent in same turn must be prevented');

    // 3. Independent peer cannot delegate to another peer (gets structured alternatives), but CAN delegate to own resident subagent
    await control({ action: 'user_message', room, text: '@수소 ROLE-PEER-DELEGATE' });
    await until(async () => fs.existsSync(path.join(root, 'mcp-peer.json')) && (await state()).members.every(m => !m.busy), 'peer delegate check');
    const mcpPeer = JSON.parse(fs.readFileSync(path.join(root, 'mcp-peer.json'), 'utf8'));
    assert.match(mcpPeer[0], /delegate:ERR.*"relation":"independent_peer".*call_agent/);
    assert.match(mcpPeer[1], /delegate:OK/, 'resident subagent delegation must still succeed');

    // 4. Stalled unit recovery prioritizes exec_supervisor over decision_lead/other peers
    const before2 = new Set((await state()).rooms.map(r => r.id));
    await control({ action: 'create', name: 'role-stall-room' });
    const room2 = (await state()).rooms.find(r => !before2.has(r.id)).id;
    const sup2 = randomUUID(), dec2 = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'네온2','approved')").run(sup2, room2);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'claude',?,'dev')").run(sup2, root, 't-' + sup2);
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'아스트라2','approved')").run(dec2, room2);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'codex',?,'dev')").run(dec2, root, 't-' + dec2);
    await control({ action: 'room_ranking', room: room2, mode: 'broadcast', enabled: false, execSupervisor: sup2, decisionLead: dec2 });
    const oldAt = new Date(Date.now() - 20 * 60000).toISOString();
    db.prepare("INSERT OR IGNORE INTO members(id,room,name,state) VALUES(?,'"+room2+"','나','human')").run('human:' + room2);
    const uSeq = Number(db.prepare("INSERT INTO messages(room,author,request,body,created) VALUES(?,?,?,?,?)").run(room2, 'human:' + room2, 'test', '할 일 요청', oldAt).lastInsertRowid);
    db.prepare("INSERT INTO work_units(seq,room,checklist,created) VALUES(?,?,?,?)")
      .run(uSeq, room2, JSON.stringify([{ text: '미완료 항목', state: 'open' }]), oldAt);
    const resumeFile = path.join(root, 'resumed-by-' + uSeq + '.txt');
    await until(async () => fs.existsSync(resumeFile) && (await state()).members.every(m => !m.busy), 'stalled unit resume to exec_supervisor', 45000);
    const resumedPrompt = fs.readFileSync(resumeFile, 'utf8');
    assert.match(resumedPrompt, /You are the exec-supervisor/, 'stalled unit must resume on exec_supervisor: ' + resumedPrompt.slice(0, 160) + ' ... ' + (resumedPrompt.match(/Display name:"[^"]*"/) || [''])[0]);

    // 5. Unset compatibility works too:
    await control({ action: 'room_ranking', room, mode: 'broadcast', enabled: false, execSupervisor: null, decisionLead: null });
    const unsetCfg = (await state()).ranking.find(r => r.room === room);
    assert.equal(unsetCfg.exec_supervisor, null);
    assert.equal(unsetCfg.decision_lead, null);

    console.log('Passed: role separation persistence, duplicate mapping, judge/turn prompts, delegate/call_agent rules, and unset compatibility.');
  } finally {
    db.close();
    hub.kill();
    await once(hub, 'exit').catch(() => {});
    await removeTempRoot(root);
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });

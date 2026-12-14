'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Exercises the real hub cliTurn context assembly with a temporary project and mocked CLI.
// Run: node collab-recent-context-e2e-test.cjs
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-context-e2e-'));
for (const name of fs.readdirSync(__dirname)) {
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name)) {
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
  }
}
fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), { recursive: true });
for (const dir of ['.codex', 'local', 'home']) fs.mkdirSync(path.join(root, dir));
fs.writeFileSync(path.join(root, '.codex', 'config.toml'), '');
fs.writeFileSync(path.join(root, 'local', 'cli.json'), JSON.stringify({ codex: process.execPath }));
const promptLog = path.join(root, 'prompts.jsonl');
fs.writeFileSync(path.join(root, 'managed-codex.cjs'), `
const fs = require('node:fs');
exports.diagnoseCliFailure = () => ({cliCode:'cli_error'});
exports.discoverModels = async () => [];
exports.cliCommand = () => null;
exports.runCodex = async (project,prompt,session) => {
  fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify({session,prompt})+'\\n');
  if (prompt.includes('You are the response-priority judge')) return {id:session||'mock-judge',reply:JSON.stringify({ranks:[{name:'CoordA',rank:1},{name:'CoordB',rank:1},{name:'Direct',rank:1}],coordinate:true,coordinateMode:'work',direct:['Direct'],wrapUp:false,workItems:[{text:'Immediate independent task',owner:'Direct'}]})};
  if (prompt.startsWith('[Agent Room coordination turn:')) {
    if (prompt.includes('FIRST speaker in Round 1')) return {id:session||'mock-thread',reply:JSON.stringify({note:'[CHANGE: initial plan]',taskNote:'Coordinate implementation task',files:['coordination.txt'],work:true,checklist:['Coordinated task completes']})};
    return {id:session||'mock-thread',reply:JSON.stringify({note:'[AGREED]',files:['coordination.txt'],work:true})};
  }
  if (session==='thread-direct') { await new Promise(resolve=>setTimeout(resolve,10000)); return {id:session,reply:'Direct task completed'}; }
  return {id:session||'mock-thread',reply:'Mock response'};
};
`);
const env = { ...process.env, ROOM_PORT: '0', AGENT_ROOM_PROJECT: root, USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home') };
delete env.OneDrive; delete env.OneDriveConsumer; delete env.OneDriveCommercial;
let hub, config, db, errors = '';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(100); }
  throw new Error('Timed out: ' + label + '\n' + errors.slice(-2000));
}
async function startHub() {
  fs.rmSync(path.join(root, 'local', 'hub.json'), { force: true });
  hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  hub.stderr.on('data', chunk => errors += chunk);
  config = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(root, 'local', 'hub.json'), 'utf8')); } catch { return null; } }, 'hub config');
}
async function stopHub() {
  if (!hub || hub.exitCode !== null) return;
  const closed = once(hub, 'exit'); hub.kill(); await closed;
}
async function control(body) {
  const cookie = 'agent_room=' + fs.readFileSync(path.join(root, 'local', 'browser-key'), 'utf8').trim();
  const response = await fetch(config.url + '/control', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: config.url, Cookie: cookie }, body: JSON.stringify(body) });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  return data;
}
async function state() { return (await fetch(config.url + '/state', { headers: { Authorization: 'Bearer ' + config.token } })).json(); }
function run(sql, ...args) { return db.prepare(sql).run(...args); }
function all(sql, ...args) { return db.prepare(sql).all(...args); }
function one(sql, ...args) { return db.prepare(sql).get(...args); }
async function makeRoom(name) {
  const before = new Set((await state()).rooms.map(room => room.id));
  await control({ action: 'create', name });
  return (await state()).rooms.find(room => !before.has(room.id)).id;
}
function addAgent(room, id, name, paused = 1) {
  run('INSERT INTO members(id,room,name,state,paused) VALUES(?,?,?,\'approved\',?)', id, room, name, paused);
  run('INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,?,?,\'dev\')', id, root, 'codex', 'thread-' + id);
}
function addContext(room, author, request, body, recipient = null) {
  const seq = Number(run('INSERT INTO messages(room,author,request,body,created,recipient) VALUES(?,?,?,?,?,?)', room, author, request, body, new Date().toISOString(), recipient).lastInsertRowid);
  run("INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,'context_only',0)", seq, 'target');
  return seq;
}

(async () => {
  try {
    await startHub();
    db = new DatabaseSync(path.join(root, 'local', 'rooms.db'));
    db.exec('PRAGMA busy_timeout=5000');
    const room = await makeRoom('context-e2e');
    run("INSERT OR IGNORE INTO members(id,room,name,state) VALUES(?,?,'user (나)','human')", 'human:' + room, room);
    addAgent(room, 'target', 'Target', 0);
    addAgent(room, 'peer', 'Peer', 1);

    // Twelve older shared messages should be omitted once the recent-ten window is assembled.
    for (let i = 1; i <= 12; i++) addContext(room, 'peer', 'reply:old:' + i, 'OLD_' + String(i).padStart(2, '0'));
    // Completed turn interim output must be cleared when its final answer exists.
    const doneInterim1 = addContext(room, 'peer', 'interim:finished:0', 'FINISHED_INTERIM_ONE');
    const doneInterim2 = addContext(room, 'peer', 'interim:finished:1', 'FINISHED_INTERIM_TWO');
    addContext(room, 'peer', 'reply:finished', 'FINISHED_FINAL');
    // An interim from a turn still in progress remains eligible as live context.
    run("INSERT INTO members(id,room,name,state,paused) VALUES(?,?,?,'approved',1)", 'ongoing', room, 'Ongoing');
    const activeInterim = addContext(room, 'ongoing', 'interim:active:0', 'ACTIVE_INTERIM');
    const fresh = [];
    for (let i = 1; i <= 8; i++) fresh.push(addContext(room, 'peer', 'reply:recent:' + i, 'RECENT_' + String(i).padStart(2, '0')));
    // A legitimate private message to Peer has no delivery for Target and must stay out of Target's turn.
    const privateSeq = Number(run('INSERT INTO messages(room,author,request,body,created,recipient) VALUES(?,?,?,?,?,?)', room, 'human:' + room, 'dm:private', 'PRIVATE_ONLY_PEER', new Date().toISOString(), 'peer').lastInsertRowid);
    run("INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,'queued',1)", privateSeq, 'peer');

    const marker = 'CURRENT_REQUEST_CONTEXT_E2E';
    await control({ action: 'user_message', room, text: marker });
    const captured = await until(() => {
      if (!fs.existsSync(promptLog)) return null;
      const prompts = fs.readFileSync(promptLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      return prompts.find(item => item.session === 'thread-target' && item.prompt.includes(marker));
    }, 'target prompt capture');
    const prompt = captured.prompt;
    assert.ok(prompt.includes('RECENT_01') && prompt.includes('RECENT_08'), 'the selected newest shared messages should be present');
    assert.ok(!prompt.includes('OLD_01') && !prompt.includes('OLD_12'), 'older unseen context should be omitted after the newest ten; OLD_12=' + prompt.indexOf('OLD_12') + ' snippet=' + prompt.slice(Math.max(0,prompt.indexOf('OLD_12')-180),prompt.indexOf('OLD_12')+180));
    assert.ok(!prompt.includes('FINISHED_INTERIM_ONE') && !prompt.includes('FINISHED_INTERIM_TWO'), 'interim output from a completed turn should be omitted');
    assert.ok(prompt.includes('FINISHED_FINAL'), 'the completed turn final answer should remain as context');
    assert.ok(prompt.includes('ACTIVE_INTERIM'), 'interim output from a still-running turn should remain as context');
    assert.ok(!prompt.includes('PRIVATE_ONLY_PEER'), 'a private message addressed to another agent should not leak');
    const selected = [...prompt.matchAll(/RECENT_(\d\d)/g)].map(match => match[1]);
    assert.deepEqual([...new Set(selected)].sort(), ['01','02','03','04','05','06','07','08']);
    assert.ok(one('SELECT state FROM deliveries WHERE seq=? AND member=?', doneInterim1, 'target')?.state === 'context_seen');
    assert.ok(one('SELECT state FROM deliveries WHERE seq=? AND member=?', doneInterim2, 'target')?.state === 'context_seen');
    assert.ok(one('SELECT state FROM deliveries WHERE seq=? AND member=?', activeInterim, 'target')?.state === 'context_only');
    console.log('Passed: actual hub cliTurn prompt includes exactly the newest ten unseen messages, keeps a running interim and completed final, clears finished interims, and excludes other-recipient private content.');
    // Exercise auto-ranking -> direct start + multi-agent coordination -> collab job completion.
    const coordRoom = await makeRoom('coordination-direct-e2e');
    run("INSERT OR IGNORE INTO members(id,room,name,state) VALUES(?,?,'user (나)','human')", 'human:' + coordRoom, coordRoom);
    addAgent(coordRoom, 'coord-a', 'CoordA', 0);
    addAgent(coordRoom, 'coord-b', 'CoordB', 0);
    addAgent(coordRoom, 'direct', 'Direct', 0);
    run("INSERT INTO room_ranking(room,enabled,mode,judge_provider,judge_model,judge_effort) VALUES(?,1,'ranking','codex','mock','low')", coordRoom);
    const coordMarker = 'COORDINATION_DIRECT_COMPLETION_E2E';
    await control({ action: 'user_message', room: coordRoom, text: coordMarker });
    const coordSeq = await until(() => one('SELECT seq FROM messages WHERE room=? AND body=?', coordRoom, coordMarker)?.seq, 'coordination request stored');
    const jobWhileDirectRuns = await until(async () => {
      const job = (await state()).jobs?.find(item => item.id === coordSeq);
      const delivery = one('SELECT state FROM deliveries WHERE seq=? AND member=?', coordSeq, 'direct')?.state;
      return job?.tasks?.length === 3 && ['queued','working','submitting','accepted'].includes(delivery) ? job : null;
    }, 'three work items including direct assignment');
    assert.notEqual(jobWhileDirectRuns.status, 'done', 'job must remain open while the direct assignment is queued or running');
    assert.equal(jobWhileDirectRuns.tasks.find(task => task.owner === 'Direct')?.status, 'working', 'direct-start task must be tracked by the collaborative job');
    await sleep(700);
    const during = (await state()).jobs?.find(item => item.id === coordSeq);
    assert.notEqual(during?.status, 'done', 'the completion summary must not precede the direct task result');
    await until(() => one('SELECT state FROM deliveries WHERE seq=? AND member=?', coordSeq, 'direct')?.state === 'answered', 'direct assignment answered', 15000);
    await sleep(6000); // allow the periodic collaborative-job sweep to observe the final delivery state
    const finalJob = (await state()).jobs?.find(item => item.id === coordSeq);
    const directFinal = finalJob?.tasks?.find(task => task.owner === 'Direct');
    assert.equal(directFinal?.status, 'done', 'all deliveries are answered and the direct owner has no pending delivery, wait, or question, so the immediate-start task must stop reporting working');
    // The judge's checklist is compared against evidence in a wrap-up review turn before the job may close.
    // That review is queued for an idle participant and the card shows running (not blocked) meanwhile.
    if (finalJob?.status !== 'done') {
      assert.equal(finalJob?.status, 'running', 'while the wrap-up review runs the job is running, not blocked');
      assert.ok(one("SELECT 1 FROM deliveries d JOIN messages m ON m.seq=d.seq WHERE m.request=? AND d.state IN ('queued','working','submitting','accepted','answered')", 'job-review:' + coordSeq), 'a wrap-up review turn was assigned');
    } else assert.ok(finalJob.summarySeq);
    assert.ok(all("SELECT seq FROM messages WHERE request=?", 'job-summary:' + coordSeq).length <= (finalJob?.status === 'done' ? 1 : 0), 'job summary only after the review, and at most once');
    console.log('Passed: live ranking, coordination, direct immediate start and completion share one job; no early summary while Direct is still running.');
  } catch (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    db?.close();
    await stopHub();
    removeTempRoot(root);
  }
})();

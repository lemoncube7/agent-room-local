'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { removeTempRoot } = require('./temp-cleanup.cjs');
const limits = require('./limits.cjs');
const insights = require('./work-insights.cjs');
const { writeSpoolResult } = require('./bridge.cjs');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, label, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await check(); if (v) return v; await sleep(200); }
  throw Error('Timed out: ' + label);
}

async function stopHub(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exitP = once(proc, 'exit');
  proc.kill();
  await Promise.race([exitP, sleep(3000)]);
}

async function testBridgeWriteSpoolResult() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-spool-write-'));
  const origRename = fs.renameSync;
  try {
    // 1. Transient EPERM on first rename succeeds on retry
    let calls = 0;
    fs.renameSync = (from, to) => {
      calls++;
      if (calls === 1) throw Object.assign(Error('locked'), { code: 'EPERM' });
      return origRename(from, to);
    };
    const r1 = path.join(dir, 'one.result.json');
    await writeSpoolResult(r1, { ok: true, result: { reply: 'retried' } });
    assert.equal(calls, 2);
    assert.equal(JSON.parse(fs.readFileSync(r1, 'utf8')).result.reply, 'retried');

    // 2. Permanent EPERM on all 3 renames falls back to direct write + removes .tmp
    fs.renameSync = () => { throw Object.assign(Error('perm denied'), { code: 'EPERM' }); };
    const r2 = path.join(dir, 'two.result.json');
    await writeSpoolResult(r2, { ok: true, result: { reply: 'direct-fallback' } });
    assert.equal(JSON.parse(fs.readFileSync(r2, 'utf8')).result.reply, 'direct-fallback');
    assert.equal(fs.existsSync(r2 + '.tmp'), false);
  } finally {
    fs.renameSync = origRename;
    try { removeTempRoot(dir); } catch {}
  }
}

async function main() {
  const hardTimer = setTimeout(() => { console.error('insights-and-recovery-test timed out'); process.exit(1); }, 90000);
  try {
    await testBridgeWriteSpoolResult();
  // 1. limits.cjs confidence classification
  const measured = limits.agentQuotaSummary('codex', 'gpt-6.2-sol', { codex: { windows: { five_hour: { utilization: 0.25, resets_at: Date.now() + 3600000 } } } });
  assert.equal(measured.confidence, 'measured');
  assert.equal(measured.minRemainingPct, 75);
  const est = limits.agentQuotaSummary('codex', 'gpt-6.2-sol', { codex: { windows: { five_hour: { utilization: 0.8, resets_at: Date.now() - 1000 } } } });
  assert.equal(est.confidence, 'estimated');
  const unk = limits.agentQuotaSummary('codex', 'gpt-6.2-sol', { codex: { windows: { five_hour: { resets_at: Date.now() + 3600000 } } } });
  assert.equal(unk.confidence, 'unknown');

  // 2. Hub integration: before= pagination, remote room-scope 403 checks, diagnose_stuck .result.json.tmp, request_timeline, reconfigure_coordination
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-insights-'));
  for (const name of fs.readdirSync(__dirname)) {
    if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name)) {
      fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
    }
  }
  fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), { recursive: true });
  for (const dir of ['.codex', 'local', 'home']) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
  fs.writeFileSync(path.join(root, 'local/cli.json'), JSON.stringify({ codex: process.execPath, claude: process.execPath }));
  fs.writeFileSync(path.join(root, 'local/settings.json'), JSON.stringify({ agentHosts: false }));

  const env = { ...process.env, ROOM_PORT: '0', AGENT_ROOM_PROJECT: root, USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home') };
  delete env.OneDrive; delete env.OneDriveConsumer; delete env.OneDriveCommercial;
  const hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], { env, stdio: 'ignore', windowsHide: true });
  try {
    const config = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(root, 'local/hub.json'), 'utf8')); } catch { return null; } }, 'hub.json');
    const cookie = 'agent_room=' + fs.readFileSync(path.join(root, 'local/browser-key'), 'utf8').trim();
    const localPost = async body => {
      const r = await fetch(config.url + '/control', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: config.url, Cookie: cookie }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const remotePost = async body => {
      const r = await fetch(config.url + '/control', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.token }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };

    const created1 = await localPost({ action: 'create', name: 'shared-room' });
    const sharedRoom = created1.body.rooms[0].id;
    const created2 = await localPost({ action: 'create', name: 'private-room' });
    const privateRoom = created2.body.rooms.find(r => r.id !== sharedRoom).id;

    // Populate >130 messages in privateRoom to test before= paging reaching seq 1
    const db = new DatabaseSync(path.join(root, 'local/rooms.db'));
    db.exec('PRAGMA busy_timeout=5000');
    const humanId = 'human:' + privateRoom;
    db.prepare("INSERT OR IGNORE INTO members(id,room,name,state) VALUES(?,?,?,'human')").run(humanId, privateRoom, '나');
    const insMsg = db.prepare("INSERT INTO messages(room,author,request,body,created) VALUES(?,?,?,?,?)");
    let firstSeq = 0, lastSeq = 0;
    for (let i = 1; i <= 130; i++) {
      const seq = Number(insMsg.run(privateRoom, humanId, 'page-test-' + i, 'msg-' + i, new Date(Date.now() + i).toISOString()).lastInsertRowid);
      if (i === 1) firstSeq = seq;
      lastSeq = seq;
    }
    // Create an approved member + leftover .result.json.tmp to verify diagnoseStuck detection
    const mId = 'm-stuck-1';
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,?,'approved')").run(mId, privateRoom, '진단테스트');
    db.prepare("INSERT INTO cli_sessions(member,provider,model,project) VALUES(?,'codex','gpt-6.2-sol',?)").run(mId, root);
    db.prepare("INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,'working',1)").run(lastSeq, mId);
    fs.mkdirSync(path.join(root, 'local/spool'), { recursive: true });
    fs.writeFileSync(path.join(root, 'local/spool', lastSeq + '-' + mId + '.result.json.tmp'), JSON.stringify({ ok: true, result: { reply: 'recovered' } }));
    db.close();

    // Test before= paging reaches firstSeq
    const p1 = await (await fetch(config.url + '/state?room=' + encodeURIComponent(privateRoom) + '&limit=60&logs=0&ctx=0&brief=1', { headers: { Authorization: 'Bearer ' + config.token } })).json();
    assert.equal(p1.messages.length, 60);
    assert.equal(p1.hasMoreMessages, true);
    const p2 = await (await fetch(config.url + '/state?room=' + encodeURIComponent(privateRoom) + '&before=' + p1.messages[0].seq + '&limit=60&logs=0&ctx=0&brief=1', { headers: { Authorization: 'Bearer ' + config.token } })).json();
    assert.equal(p2.messages.length, 60);
    assert.equal(p2.hasMoreMessages, true);
    const p3 = await (await fetch(config.url + '/state?room=' + encodeURIComponent(privateRoom) + '&before=' + p2.messages[0].seq + '&limit=60&logs=0&ctx=0&brief=1', { headers: { Authorization: 'Bearer ' + config.token } })).json();
    assert.equal(p3.messages.length, 10);
    assert.equal(p3.hasMoreMessages, false);
    assert.equal(p3.messages[0].seq, firstSeq);

    // Local insights work cleanly
    const tlLocal = await localPost({ action: 'request_timeline', seq: lastSeq });
    assert.equal(tlLocal.status, 200);
    assert.equal(tlLocal.body.ok, true);
    const diagLocal = await localPost({ action: 'diagnose_stuck', room: privateRoom });
    assert.equal(diagLocal.status, 200);
    assert.equal(diagLocal.body.items[0].status, 'spool_tmp', 'diagnoseStuck detects <seq>-<member>.result.json.tmp');
    const effLocal = await localPost({ action: 'model_efficiency', room: privateRoom });
    assert.equal(effLocal.status, 200);

    // Remote session cannot access unshared privateRoom on any of the 5 new actions
    for (const body of [
      { action: 'request_timeline', seq: lastSeq },
      { action: 'model_efficiency', room: privateRoom },
      { action: 'model_efficiency' },
      { action: 'diagnose_stuck', room: privateRoom },
      { action: 'stop_coordination', room: privateRoom },
      { action: 'reconfigure_coordination', room: privateRoom, members: [mId], mode: 'discuss' },
    ]) {
      const r = await remotePost(body);
      assert.equal(r.status, 403, 'remote access blocked for unshared room on ' + body.action);
    }

    // 3. Real hub recovery from leftover .result.json.tmp (>800ms old) on restart
    await stopHub(hub);
    const recMember = 'm-recover-1';
    const dbRec = new DatabaseSync(path.join(root, 'local/rooms.db'));
    dbRec.exec('PRAGMA busy_timeout=5000');
    dbRec.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,?,'approved')").run(recMember, privateRoom, '복구테스트');
    dbRec.prepare("INSERT INTO cli_sessions(member,provider,model,project,thread) VALUES(?,'codex','gpt-6.2-sol',?,'mock-thread')").run(recMember, root);
    dbRec.prepare("INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,'working',1)").run(lastSeq, recMember);
    dbRec.close();
    const spoolId = lastSeq + '-' + recMember;
    const jobFile = path.join(root, 'local/spool', spoolId + '.job.json');
    const resultFile = path.join(root, 'local/spool', spoolId + '.result.json');
    const tmpFile = resultFile + '.tmp';
    fs.writeFileSync(jobFile, JSON.stringify({ inputSeq: lastSeq, participant: recMember, project: root, prompt: '', session: 'mock-thread', provider: 'codex', model: 'gpt-6.2-sol', resultFile, pidFile: path.join(root, 'local/spool', spoolId + '.pid') }));
    fs.writeFileSync(tmpFile, JSON.stringify({ ok: true, result: { id: 'tmp-sess', reply: 'tmp-recovered-reply' } }));
    const past = new Date(Date.now() - 2500);
    fs.utimesSync(tmpFile, past, past);
    try { fs.rmSync(path.join(root, 'local/hub.json'), { force: true }); } catch {}

    const hub2 = spawn(process.execPath, [path.join(root, 'hub.cjs')], { env, stdio: 'ignore', windowsHide: true });
    try {
      const cfg2 = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(root, 'local/hub.json'), 'utf8')); } catch { return null; } }, 'hub2.json');
      const recovered = await until(async () => {
        const st = await (await fetch(cfg2.url + '/state?room=' + encodeURIComponent(privateRoom) + '&limit=10&logs=0', { headers: { Authorization: 'Bearer ' + cfg2.token } })).json();
        return st.messages.find(m => m.body === 'tmp-recovered-reply');
      }, 'recovered reply from .result.json.tmp');
      assert.equal(recovered.body, 'tmp-recovered-reply');
    } finally {
      await stopHub(hub2);
    }

    console.log('Passed: writeSpoolResult retry/fallback, hub .result.json.tmp recovery, limits confidence, before= pagination to seq 1, diagnose_stuck, and remote 403 enforcement.');
  } finally {
    await stopHub(hub);
    await sleep(400);
    try { removeTempRoot(root); } catch {}
  }
  } finally { clearTimeout(hardTimer); }
}
main().catch(err => { console.error(err); process.exitCode = 1; });

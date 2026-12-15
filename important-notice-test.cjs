'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// Important notice test (#7969 Stage 4):
// Verifies important MCP tool & [[IMPORTANT:...]] tag, ignoring code blocks & blockquotes,
// non-blocking execution (no WAIT), persistence across hub restart, ack_important & history,
// and direct-connect (/api/room/direct) remote sharing scope enforcement.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-important-'));
for (const name of fs.readdirSync(__dirname)) {
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
}
fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), { recursive: true });
for (const dir of ['.codex', 'local', 'home', 'docs/architecture']) fs.mkdirSync(path.join(root, dir), { recursive: true });
fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
fs.writeFileSync(path.join(root, 'local/cli.json'), JSON.stringify({ codex: process.execPath, claude: process.execPath }));
fs.writeFileSync(path.join(root, 'local/settings.json'), JSON.stringify({ agentHosts: false }));
const DIRECT_KEY = 'k'.repeat(48);
fs.writeFileSync(path.join(root, 'local/remote-config.json'), JSON.stringify({ site: 'https://remote.example', deviceKey: 'd'.repeat(48), siteAccess: '', enabled: false, remoteMode: 'both', directKey: DIRECT_KEY }));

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
  const reqPart = p.split('\\n\\n').at(-1);
  if (reqPart.includes('IMP-MCP-TEST') && !p.includes('auto-continue')) {
    const out = await mcp(options, [
      ['important', { summary: '중요 설계 결정 필요: DB 마이그레이션' }]
    ]);
    fs.writeFileSync(path.join(project, 'mcp-imp.json'), JSON.stringify(out));
    return { id: session || 't1', reply: '필독 등록 후 계속 진행합니다.\\n[[CONTINUE]]' };
  }
  if (reqPart.includes('IMP-TAG-TEST')) {
    return {
      id: session || 't1',
      reply: [
        '일반 보고 본문입니다.',
        '\`\`\`',
        '[[IMPORTANT: 코드블록 예시는 무시되어야 함]]',
        '\`\`\`',
        '> [[IMPORTANT: 인용문도 무시되어야 함]]',
        '[[IMPORTANT: 실제 장애 발견: 포트 충돌]]'
      ].join('\\n')
    };
  }
  return { id: session || 't1', reply: '후속 작업 완료' };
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

async function startHub() {
  hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  hub.stderr.on('data', p => { errors += p; });
  config = await until(() => {
    try { return JSON.parse(fs.readFileSync(path.join(root, 'local/hub.json'), 'utf8')); } catch { return null; }
  }, 'hub.json');
}

async function stopHub() {
  if (!hub) return;
  hub.kill();
  await once(hub, 'exit').catch(() => {});
  try { fs.unlinkSync(path.join(root, 'local/hub.json')); } catch {}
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
  await startHub();
  const db = new DatabaseSync(path.join(root, 'local/rooms.db'));
  db.exec('PRAGMA busy_timeout=5000');

  try {
    const before = new Set((await state()).rooms.map(r => r.id));
    await control({ action: 'create', name: 'shared-room' });
    const sharedRoom = (await state()).rooms.find(r => !before.has(r.id)).id;
    await control({ action: 'create', name: 'private-room' });
    const privateRoom = (await state()).rooms.find(r => r.id !== sharedRoom && !before.has(r.id)).id;

    // Exclude private-room from remote sharing
    db.prepare('DELETE FROM remote_rooms WHERE room=?').run(privateRoom);
    db.prepare('INSERT OR IGNORE INTO remote_excluded(room) VALUES(?)').run(privateRoom);

    const a1 = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'클로드','approved')").run(a1, sharedRoom);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'claude',?,'dev')").run(a1, root, 't-' + a1);

    const a2 = randomUUID();
    db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,'비밀에이전트','approved')").run(a2, privateRoom);
    db.prepare("INSERT INTO cli_sessions(member,project,provider,thread,permission_profile) VALUES(?,?,'claude',?,'dev')").run(a2, root, 't-' + a2);

    // 1. MCP important tool + non-blocking [[CONTINUE]] execution
    await control({ action: 'user_message', room: sharedRoom, text: '@클로드 IMP-MCP-TEST' });
    await until(async () => (await state()).messages.some(m => m.room === sharedRoom && m.body === '후속 작업 완료') && (await state()).members.every(m => !m.busy), 'mcp important + continue');
    const mcpImp = JSON.parse(fs.readFileSync(path.join(root, 'mcp-imp.json'), 'utf8'));
    assert.ok(mcpImp[0].includes('important'));
    assert.match(mcpImp[1], /important:OK/);

    // 2. [[IMPORTANT:...]] tag ignoring fenced code block & blockquote
    await control({ action: 'user_message', room: sharedRoom, text: '@클로드 IMP-TAG-TEST' });
    await until(async () => (await state()).importantNotices.some(n => n.summary === '실제 장애 발견: 포트 충돌') && (await state()).members.every(m => !m.busy), 'tag important');

    // Also create a notice in privateRoom
    await control({ action: 'user_message', room: privateRoom, text: '@비밀에이전트 IMP-TAG-TEST' });
    await until(async () => (await state()).importantNotices.some(n => n.room === privateRoom), 'private important');

    const s1 = await state();
    const sharedNotices = s1.importantNotices.filter(n => n.room === sharedRoom);
    assert.equal(sharedNotices.length, 2, 'only 2 real important notices (code block and quote must be ignored)');
    assert.ok(sharedNotices.every(n => n.seq > 0 && !n.acked_at));

    // 3. Direct-connect (/api/room/direct) must only expose sharedRoom notices, never privateRoom
    const directRes = await fetch(config.url + '/api/room/direct?room=' + encodeURIComponent(sharedRoom), {
      headers: { Origin: 'https://remote.example', Authorization: 'Bearer ' + DIRECT_KEY }
    });
    assert.equal(directRes.status, 200);
    const directJson = await directRes.json();
    assert.equal(directJson.snapshot.importantNotices.length, 2);
    assert.ok(directJson.snapshot.importantNotices.every(n => n.room === sharedRoom));

    const privDirectRes = await fetch(config.url + '/api/room/direct?room=' + encodeURIComponent(privateRoom), {
      headers: { Origin: 'https://remote.example', Authorization: 'Bearer ' + DIRECT_KEY }
    });
    assert.equal(privDirectRes.status, 404, 'unshared room must be refused on direct connect');

    // 4. Restart persistence + ack_important keeps history
    await stopHub();
    await startHub();
    const afterRestart = await state();
    const targetNotice = afterRestart.importantNotices.find(n => n.room === sharedRoom && n.summary === '실제 장애 발견: 포트 충돌');
    assert.ok(targetNotice && !targetNotice.acked_at, 'unacked important notice must survive hub restart');

    await control({ action: 'ack_important', room: sharedRoom, id: targetNotice.id });
    const afterAck = await state();
    const ackedRow = afterAck.importantNotices.find(n => n.id === targetNotice.id);
    assert.ok(ackedRow && ackedRow.acked_at, 'acked important notice must remain in history with acked_at');

    // 5. Remote Site handler (/api/room/browser ack_important) + push.mjs high urgency & unique tag
    const { handleRoom } = await import(require('node:url').pathToFileURL(path.join(root, 'remote-site/handler.mjs')).href);
    const { sendReplyPush } = await import(require('node:url').pathToFileURL(path.join(root, 'remote-site/cloudflare/push.mjs')).href);
    const siteDb = new DatabaseSync(':memory:');
    siteDb.exec(`
      CREATE TABLE remote_rooms(id TEXT PRIMARY KEY, name TEXT NOT NULL, node TEXT);
      CREATE TABLE remote_commands(id TEXT PRIMARY KEY, text TEXT NOT NULL, created INTEGER NOT NULL, room TEXT, delivered INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE remote_push_key(id INTEGER PRIMARY KEY, private_jwk TEXT NOT NULL, public_key TEXT NOT NULL);
      CREATE TABLE remote_push_subscriptions(endpoint TEXT PRIMARY KEY, owner_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL);
    `);
    siteDb.prepare('INSERT INTO remote_rooms(id,name) VALUES(?,?)').run(sharedRoom, 'shared-room');
    const wrapD1 = (sqlite) => {
      const prep = (sql) => {
        const make = (params = []) => ({
          bind: (...p) => make(p),
          first: async () => sqlite.prepare(sql).get(...params) ?? null,
          all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
          run: async () => ({ meta: sqlite.prepare(sql).run(...params) })
        });
        return make();
      };
      return { prepare: prep, batch: async (list) => Promise.all(list.map(s => s.run())) };
    };
    const d1 = wrapD1(siteDb);
    const envSite = { DB: d1, REMOTE_OWNER_ID: 'owner-1', REMOTE_DEVICE_KEY: 'k'.repeat(40), BEARER_VERIFIED: true };
    const reqAckOk = new Request('https://site.example/api/room/browser', {
      method: 'POST',
      headers: { Origin: 'https://site.example', 'Content-Type': 'application/json', Authorization: 'Bearer tok', 'oai-authenticated-user-id': 'owner-1' },
      body: JSON.stringify({ id: randomUUID(), room: sharedRoom, control: 'ack_important', id_target: targetNotice.id })
    });
    const resAckOk = await handleRoom(reqAckOk, envSite);
    assert.equal(resAckOk.status, 200, 'Site /api/room/browser must accept ack_important');
    const reqAckBad = new Request('https://site.example/api/room/browser', {
      method: 'POST',
      headers: { Origin: 'https://site.example', 'Content-Type': 'application/json', Authorization: 'Bearer tok', 'oai-authenticated-user-id': 'owner-1' },
      body: JSON.stringify({ id: randomUUID(), room: sharedRoom, control: 'ack_important', id_target: 'not-a-uuid' })
    });
    const resAckBad = await handleRoom(reqAckBad, envSite);
    assert.equal(resAckBad.status, 400, 'Site /api/room/browser must reject malformed ack_important id_target');

    // Push tag & Urgency: 'high' verification for important notices
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const b64u = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const authBytes = require('node:crypto').randomBytes(16);
    siteDb.prepare('INSERT INTO remote_push_subscriptions VALUES(?,?,?,?,?)')
      .run('https://fcm.googleapis.com/fcm/send/imp-test', 'owner-hash', Date.now() + 60000, b64u(rawPub), b64u(authBytes));
    const pushCalls = [];
    const pushRes = await sendReplyPush(d1, 'owner-hash', 'https://site.example', {
      kind: 'important', id: targetNotice.id, room: sharedRoom, name: '필독 · 클로드', text: '실제 장애 발견'
    }, async (url, opts) => { pushCalls.push({ url: String(url), headers: opts.headers }); return new Response('', { status: 201 }); });
    assert.equal(pushRes.accepted, 1);
    assert.equal(pushCalls[0].headers.Urgency, 'high', 'important push must use high urgency');
    siteDb.close();

    console.log('Passed: important MCP/tag, code/quote ignore, non-blocking execution, restart persistence, ack history, remote scope, Site ack_important, and high-urgency push.');
  } finally {
    db.close();
    await stopHub();
    await removeTempRoot(root);
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });

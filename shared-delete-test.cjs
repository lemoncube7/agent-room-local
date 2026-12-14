'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 공유 방 삭제가 멈춘 동기화에 막히지 않는지 본다 (seq 7306: "B5 127 TEMP"가 몇 시간 동안
// "공유 방의 연결 처리가 끝난 뒤 삭제해 주세요"로 지워지지 않았다). 상대 서버가 연결만 받고 답하지 않아
// 동기화가 늘 진행 중이어도, 삭제는 잠깐 기다린 뒤 진행되고 늦게 끝난 동기화가 방을 되살리지 않아야 한다.
// 실행: node shared-delete-test.cjs
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-shared-delete-'));
for (const name of fs.readdirSync(__dirname))
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), {recursive: true});
for (const dir of ['.codex', 'local', 'home']) fs.mkdirSync(path.join(root, dir));
fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
fs.writeFileSync(path.join(root, 'local/cli.json'), JSON.stringify({codex: process.execPath, claude: process.execPath}));
fs.writeFileSync(path.join(root, 'local/settings.json'), JSON.stringify({agentHosts: false}));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(200); }
  throw Error('Timed out: ' + label);
}

async function main() {
  // A "shared server" that accepts TCP but never answers TLS: every sync request hangs until its own timeout.
  const held = [];
  const silent = net.createServer(socket => { held.push(socket); socket.on('error', () => {}); }).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  const env = {...process.env, ROOM_PORT: '0', AGENT_ROOM_PROJECT: root, USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home'), AGENT_ROOM_SHARED_DELETE_WAIT_MS: '1500'};
  delete env.OneDrive; delete env.OneDriveConsumer; delete env.OneDriveCommercial;
  const hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], {env, stdio: 'ignore', windowsHide: true});
  try {
    const config = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(root, 'local/hub.json'), 'utf8')); } catch { return null; } }, 'hub.json');
    const cookie = 'agent_room=' + fs.readFileSync(path.join(root, 'local/browser-key'), 'utf8').trim();
    const control = async body => {
      const r = await fetch(config.url + '/control', {method: 'POST', headers: {'Content-Type': 'application/json', Origin: config.url, Cookie: cookie}, body: JSON.stringify(body)});
      return {status: r.status, data: await r.json()};
    };
    const state = async () => (await fetch(config.url + '/state?limit=1&logs=0', {headers: {Authorization: 'Bearer ' + config.token}})).json();
    const before = new Set((await state()).rooms.map(r => r.id));
    await control({action: 'create', name: 'shared-stuck'});
    const room = (await state()).rooms.find(r => !before.has(r.id)).id;
    const db = new DatabaseSync(path.join(root, 'local/rooms.db'));
    db.exec('PRAGMA busy_timeout=5000');
    db.prepare("INSERT INTO shared_room_links(room,origin,server_room,participant,device,device_key,display_name,role,applied,hydrated) VALUES(?,?,?,?,?,?,?,?,0,1)")
      .run(room, 'https://127.0.0.1:' + silent.address().port, randomUUID(), randomUUID(), randomUUID(), 'k-' + randomUUID(), 'Host', 'owner');
    db.close();
    // Let the periodic shared sync pick the room up and hang on the silent server.
    await until(() => held.length > 0, 'shared sync connects to the silent server', 20000);
    const started = Date.now();
    const res = await control({action: 'delete_room', room});
    assert.equal(res.status, 200, 'delete succeeds while a sync job hangs: ' + JSON.stringify(res.data));
    assert.ok(Date.now() - started < 8000, 'delete waits only briefly for the hanging sync');
    assert.ok(!(await state()).rooms.some(r => r.id === room), 'the room is gone');
    await sleep(11000); // the hanging request times out after 10 s; the late job must not bring the room back
    assert.ok(!(await state()).rooms.some(r => r.id === room), 'a late sync job does not bring the room back');
    console.log('Passed: a shared room is deleted even while its sync job hangs on an unreachable peer.');
  } finally {
    const closed = once(hub, 'exit'); hub.kill(); await closed;
    for (const s of held) s.destroy(); silent.close();
    await sleep(500);
    try { removeTempRoot(root); } catch {}
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

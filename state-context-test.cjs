'use strict';
// 방 화면이 /state?ctx=0으로 부르면 "문맥만 전달"(순위 0) 전달 기록을 빼고 보내는지 본다.
// 큰 방에서 /state의 약 30%가 화면이 그리지 않는 순위 0 줄이었다(2026-12-15, 481KB→329KB).
// ctx를 안 주면 예전처럼 전부 보낸다(시험·다른 호출자가 context_only를 확인함).
// 실행: node state-context-test.cjs
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-state-context-'));
for (const name of fs.readdirSync(__dirname))
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), {recursive: true});
for (const dir of ['.codex', 'local', 'home']) fs.mkdirSync(path.join(root, dir));
fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
fs.writeFileSync(path.join(root, 'local/cli.json'), JSON.stringify({codex: process.execPath, claude: process.execPath}));
fs.writeFileSync(path.join(root, 'local/settings.json'), JSON.stringify({agentHosts: false}));
const env = {...process.env, ROOM_PORT: '0', AGENT_ROOM_PROJECT: root, USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home'), AGENT_ROOM_NO_BACKGROUND: '1'};
delete env.OneDrive; delete env.OneDriveConsumer; delete env.OneDriveCommercial;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(250); }
  throw Error('Timed out: ' + label);
}

async function main() {
  const hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], {env, stdio: 'ignore', windowsHide: true});
  try {
    const config = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(root, 'local/hub.json'), 'utf8')); } catch { return null; } }, 'hub.json');
    const cookie = 'agent_room=' + fs.readFileSync(path.join(root, 'local/browser-key'), 'utf8').trim();
    const state = async q => (await fetch(config.url + '/state' + (q || ''), {headers: {Authorization: 'Bearer ' + config.token}})).json();
    const before = new Set((await state()).rooms.map(r => r.id));
    await fetch(config.url + '/control', {method: 'POST', headers: {'Content-Type': 'application/json', Origin: config.url, Cookie: cookie}, body: JSON.stringify({action: 'create', name: 'ctx'})});
    const room = (await state()).rooms.find(r => !before.has(r.id)).id;
    const db = new DatabaseSync(path.join(root, 'local/rooms.db'));
    db.exec('PRAGMA busy_timeout=5000');
    for (const id of ['ctx-a', 'ctx-b']) db.prepare("INSERT INTO members(id,room,name,state) VALUES(?,?,?,'approved')").run(id, room, id);
    const seq = Number(db.prepare("INSERT INTO messages(room,author,request,body,created) VALUES(?,?,?,?,?)").run(room, 'human:' + room, 'ctx-test', '질문', new Date().toISOString()).lastInsertRowid);
    const del = db.prepare('INSERT INTO deliveries(seq,member,state,priority,skipped,skipped_from) VALUES(?,?,?,?,?,?)');
    del.run(seq, 'ctx-a', 'answered', 1, 0, null);
    del.run(seq, 'ctx-b', 'context_only', 0, 0, null);
    const seq2 = Number(db.prepare("INSERT INTO messages(room,author,request,body,created) VALUES(?,?,?,?,?)").run(room, 'human:' + room, 'ctx-test-2', '두번째', new Date().toISOString()).lastInsertRowid);
    del.run(seq2, 'ctx-a', 'working', null, 0, null);
    del.run(seq2, 'ctx-b', 'context_seen', 0, 3, seq);
    db.close();
    const q = '?room=' + encodeURIComponent(room) + '&limit=20&logs=0';
    const mine = s => s.deliveries.filter(d => d.seq === seq || d.seq === seq2).map(d => d.member + ':' + d.state).sort();
    assert.deepEqual(mine(await state(q)), ['ctx-a:answered', 'ctx-a:working', 'ctx-b:context_only', 'ctx-b:context_seen'], 'without ctx=0 every row is sent');
    assert.deepEqual(mine(await state(q + '&ctx=0')), ['ctx-a:answered', 'ctx-a:working', 'ctx-b:context_seen'], 'ctx=0 drops priority-0 rows but keeps active (NULL) rows and rows with skipped messages');
    const ui = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    assert.match(ui, /\/state\?room=\$\{encodeURIComponent\(reqRoom\)\}&limit=\$\{limit\}&logs=0&ctx=0/, 'the room screen asks for ctx=0');
    console.log('Passed: /state?ctx=0 drops context-only delivery rows the room screen never draws.');
  } finally {
    hub.kill();
    await sleep(300);
    for (let i = 0; i < 5; i++) { try { fs.rmSync(root, {recursive: true, force: true}); break; } catch { await sleep(300); } }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

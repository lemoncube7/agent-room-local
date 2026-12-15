'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// /state가 끝난 작업 카드를 모두 싣지 않는지 본다 (seq 7206: 카드 110개 중 108개가 끝난 것, 150KB를 1.5초마다 보냄).
// 열린 카드는 전부, 끝난 카드는 24시간 안 것과 최근 30개만, 끝난 카드의 긴 지시는 앞부분만.
// 실행: node state-size-test.cjs
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-state-size-'));
for (const name of fs.readdirSync(__dirname))
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), {recursive: true});
for (const dir of ['.codex', 'local', 'home']) fs.mkdirSync(path.join(root, dir));
fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
fs.writeFileSync(path.join(root, 'local/cli.json'), JSON.stringify({codex: process.execPath, claude: process.execPath}));
fs.writeFileSync(path.join(root, 'local/settings.json'), JSON.stringify({agentHosts: false}));
const env = {...process.env, ROOM_PORT: '0', AGENT_ROOM_PROJECT: root, USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home')};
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
    await fetch(config.url + '/control', {method: 'POST', headers: {'Content-Type': 'application/json', Origin: config.url, Cookie: cookie}, body: JSON.stringify({action: 'create', name: 'size'})});
    const room = (await state()).rooms.find(r => !before.has(r.id)).id;
    const db = new DatabaseSync(path.join(root, 'local/rooms.db'));
    db.exec('PRAGMA busy_timeout=5000');
    const insert = db.prepare("INSERT INTO handoff_tasks(room,title,summary,next,owner,status,revision,updated) VALUES(?,?,?,?,NULL,?,1,?)");
    const long = '지시 '.repeat(800);
    const old = new Date(Date.now() - 3 * 86400000).toISOString();
    for (let i = 0; i < 60; i++) insert.run(room, 'old-done-' + i, '', long, 'done', new Date(Date.parse(old) + i * 1000).toISOString());
    for (let i = 0; i < 5; i++) insert.run(room, 'recent-done-' + i, '', long, 'done', new Date().toISOString());
    insert.run(room, 'open-card', '', long, 'open', old);
    // Work cards look messages up by relay_root; without this index /state took 2 s on a 7k-message DB (user seq 7502).
    assert.ok(db.prepare('PRAGMA index_list(messages)').all().some(i => i.name === 'messages_relay_root'), 'messages(relay_root) is indexed');
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT MAX(created) FROM messages WHERE relay_root=?').all(1).map(r => r.detail).join(' ');
    assert.match(plan, /messages_relay_root/, 'relay_root lookups use the index: ' + plan);
    db.close();
    const tasks = (await state('?room=' + encodeURIComponent(room) + '&limit=20&logs=0')).tasks.filter(t => t.room === room);
    const open = tasks.filter(t => t.status !== 'done'), done = tasks.filter(t => t.status === 'done');
    assert.equal(open.length, 1, 'open cards are all sent');
    assert.equal(open[0].next, long, 'an open card keeps its whole instruction');
    assert.equal(done.length, 30, 'finished cards: the recent ones plus the newest up to 30, not all 65');
    for (let i = 0; i < 5; i++) assert.ok(done.some(t => t.title === 'recent-done-' + i), 'a card finished today is kept');
    assert.ok(done.every(t => t.next.length <= 401), 'a finished card only carries an instruction preview');
    const fullRaw = JSON.stringify(await state('?room=' + encodeURIComponent(room) + '&limit=20&logs=0'));
    const briefState = await state('?room=' + encodeURIComponent(room) + '&limit=20&logs=0&ctx=0&brief=1');
    const briefTasks = briefState.tasks.filter(t => t.room === room);
    assert.equal(briefState.brief, true, 'brief=1 marks the compact response');
    assert.equal(briefTasks.length, 6, 'brief=1 keeps open cards + <24h done cards and omits older done cards');
    assert.ok(briefTasks.every(t => t.next === undefined), 'brief=1 omits heavy task instruction text');
    assert.ok(JSON.stringify(briefState).length < fullRaw.length, 'brief=1 shrinks /state payload size');
    console.log('Passed: /state sends open cards whole and only recent finished cards as previews; brief=1 drops closed details; relay_root lookups are indexed.');
  } finally {
    const closed = once(hub, 'exit'); hub.kill(); await closed;
    await sleep(500);
    try { removeTempRoot(root); } catch {}
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

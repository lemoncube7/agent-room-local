'use strict';
// 허브 장애 상황 회귀 검사 (seq 7172).
// 1) 절전으로 시계가 건너뛰어도 에이전트 턴이 "무응답"으로 재촉·종료되지 않는다 (skipSleepGap).
// 2) hub.json에 pid가 있고 /health가 바로 답한다 (앱 창 ⟳ 재기동이 옛 허브를 실제로 끄고, 기다림이 끝난다).
// 3) 4317을 잡은 허브가 바빠 늦게 답해도 두 번째 허브가 다음 포트(4318)에 따로 뜨지 않는다.
// 4) 사라진 허브가 남긴 cloudflared가 같은 로그 파일에 쓰고 있어도, 새 허브는 그 프로세스를 끄고 자기 주소를 쓴다.
// 실행: node hub-resilience-test.cjs
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {_skipSleepGap: skipSleepGap} = require('./managed-codex.cjs');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const {port} = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
function makeRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-resilience-' + tag + '-'));
  for (const name of fs.readdirSync(__dirname))
    if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name))
      fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
  fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), {recursive: true});
  for (const dir of ['.codex', 'local', 'home']) fs.mkdirSync(path.join(root, dir), {recursive: true});
  fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
  fs.writeFileSync(path.join(root, 'local', 'cli.json'), JSON.stringify({codex: process.execPath, claude: process.execPath}));
  fs.writeFileSync(path.join(root, 'local', 'settings.json'), JSON.stringify({agentHosts: false}));
  return root;
}
function hubEnv(root, extra) {
  const env = {...process.env, AGENT_ROOM_PROJECT: root, USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home'), ...extra};
  delete env.AGENT_ROOM_NO_BACKGROUND; delete env.OneDrive; delete env.OneDriveConsumer; delete env.OneDriveCommercial;
  if (!extra.ROOM_PORT) delete env.ROOM_PORT;
  return env;
}
async function until(check, label, ms = 40000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(250); }
  throw Error('Timed out: ' + label);
}
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
function get(port, pathName) {
  return new Promise((resolve, reject) => {
    http.get({host: '127.0.0.1', port, path: pathName, agent: false, timeout: 5000}, res => {
      let raw = ''; res.setEncoding('utf8'); res.on('data', c => raw += c);
      res.on('end', () => resolve({status: res.statusCode, body: raw}));
    }).on('error', reject).on('timeout', function () { this.destroy(Error('timeout')); });
  });
}

function sleepGapUnit() {
  const t0 = 1_000_000;
  const turn = {startedWall: t0, lastEvent: t0, lastStatusAt: t0, nudgeSentAt: null, lastTick: t0};
  assert.equal(skipSleepGap(turn, t0 + 15000, 15000, 'lastEvent'), 0, 'a normal tick is not a sleep');
  const wake = t0 + 15000 + 2 * 60 * 60 * 1000;
  const gap = skipSleepGap(turn, wake, 15000, 'lastEvent');
  assert.ok(gap > 60 * 60 * 1000, 'a 2h jump is seen as sleep');
  assert.ok(wake - turn.lastEvent < 60000, 'idle time after waking does not include the sleep');
  assert.ok(wake - turn.startedWall < 60000, 'the turn time limit does not include the sleep');
  const acp = {startedWall: t0, lastActivity: t0, lastStatusAt: t0, nudgeSentAt: t0, lastTick: t0};
  skipSleepGap(acp, t0 + 30 * 60 * 1000, 5000, 'lastActivity');
  assert.ok(acp.nudgeSentAt > t0 + 20 * 60 * 1000, 'a pending nudge grace is shifted too');
  console.log('PASS sleep gap is not counted as silence');
}

async function healthAndPid() {
  const root = makeRoot('health');
  const port = await freePort();
  const hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], {cwd: root, env: hubEnv(root, {AGENT_ROOM_DEFAULT_PORT: String(port)}), stdio: 'ignore', windowsHide: true});
  try {
    const info = await until(() => readJson(path.join(root, 'local', 'hub.json')), 'hub.json');
    assert.equal(info.pid, hub.pid, 'hub.json carries the hub pid for the app window restart');
    assert.equal(info.url, 'http://127.0.0.1:' + port);
    const health = await get(port, '/health');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).app, 'agent-room');
    console.log('PASS /health answers and hub.json has pid');
  } finally { hub.kill(); }
}

async function busyHubIsNotDuplicated() {
  const root = makeRoot('busy');
  const port = await freePort();
  // Something on the port that accepts connections but answers late, like a hub stuck on a huge /state.
  const held = [];
  const slow = net.createServer(socket => { held.push(socket); socket.on('error', () => {}); }).listen(port, '127.0.0.1');
  await new Promise(resolve => slow.once('listening', resolve));
  const hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], {cwd: root, env: hubEnv(root, {AGENT_ROOM_DEFAULT_PORT: String(port)}), stdio: 'ignore', windowsHide: true});
  try {
    const code = await new Promise(resolve => { hub.once('exit', resolve); setTimeout(() => resolve('still running'), 45000); });
    assert.equal(code, 0, 'the second hub steps back instead of taking the next port');
    assert.equal(readJson(path.join(root, 'local', 'hub.json')), null, 'no second hub address was published');
    console.log('PASS a slow hub on the port does not get a duplicate hub');
  } finally { try { hub.kill(); } catch {} for (const s of held) s.destroy(); slow.close(); }
}

async function strayTunnelIsKilled() {
  const root = makeRoot('stray');
  const local = path.join(root, 'local');
  const port = await freePort();
  fs.writeFileSync(path.join(local, 'remote-config.json'), JSON.stringify({remoteMode: 'direct', directKey: 'test-direct-key', enabled: false}));
  fs.copyFileSync(process.execPath, path.join(local, 'cloudflared.exe'));
  // Fake cloudflared: the orphan (pointed at a dead port) keeps writing its old address, like the 12-11 4318 leftover.
  fs.writeFileSync(path.join(local, 'tunnel'), `
const fs=require('node:fs');
const log=process.argv[process.argv.indexOf('--logfile')+1];
const orphan=process.argv.includes('http://127.0.0.1:1');
const name=orphan?'orphan-old-tunnel':'fresh-tunnel-'+process.pid;
const write=()=>{try{fs.appendFileSync(log,'INF |  https://'+name+'.trycloudflare.com  |\\n');}catch{}};
setTimeout(write,300);
if(orphan)setInterval(write,200);
setInterval(()=>{},60000);
`);
  const logFile = path.join(local, 'cloudflared-direct.log');
  const orphan = spawn(path.join(local, 'cloudflared.exe'), ['tunnel', '--url', 'http://127.0.0.1:1', '--no-autoupdate', '--logfile', logFile], {cwd: local, stdio: 'ignore', windowsHide: true, detached: true});
  orphan.unref();
  await until(() => fs.existsSync(logFile) && /orphan-old-tunnel/.test(fs.readFileSync(logFile, 'utf8')), 'orphan writing');
  const hub = spawn(process.execPath, [path.join(root, 'hub.cjs')], {cwd: root, env: hubEnv(root, {ROOM_PORT: String(port)}), stdio: 'ignore', windowsHide: true});
  let saved = null;
  try {
    saved = await until(() => { const s = readJson(path.join(local, 'direct-tunnel.json')); return s?.url ? s : null; }, 'tunnel issued');
    assert.match(saved.url, /fresh-tunnel-\d+/, 'the hub uses its own tunnel address, not the orphan one');
    await until(() => !alive(orphan.pid), 'orphan cloudflared killed', 10000);
    assert.match(fs.readFileSync(path.join(local, 'remote-connection.log'), 'utf8'), /남은 터널 프로세스 정리/);
    console.log('PASS a leftover cloudflared is cleaned up and its address is not used');
  } finally {
    hub.kill();
    try { process.kill(orphan.pid); } catch {}
    if (saved?.pid) try { process.kill(saved.pid); } catch {}
  }
}

async function main() {
  sleepGapUnit();
  await healthAndPid();
  await busyHubIsNotDuplicated();
  if (process.platform === 'win32') await strayTunnelIsKilled();
  console.log('hub-resilience-test: all passed');
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });

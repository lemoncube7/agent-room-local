'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 업데이트로 허브가 다시 켜져도 직결 터널(cloudflared)을 끄지 않고, 새 허브가 같은 주소를 이어 쓰는지 본다.
// 학교·기숙사 Wi-Fi는 공인 IP를 여럿이 같이 써서, 재시작마다 새 임시 터널을 받으면 trycloudflare가 429로 거절한다.
// 가짜 cloudflared: node.exe를 cloudflared.exe로 복사하고, local/tunnel 스크립트가 로그 파일에 주소를 쓴다.
// 실행: node direct-tunnel-keep-test.cjs
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-tunnel-keep-'));
for (const name of fs.readdirSync(__dirname))
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name === 'index.html' || name === 'VERSION') && !/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname, name), path.join(root, name));
fs.cpSync(path.join(__dirname, 'remote-site'), path.join(root, 'remote-site'), {recursive: true});
const local = path.join(root, 'local');
for (const dir of ['.codex', 'local', 'home']) fs.mkdirSync(path.join(root, dir), {recursive: true});
fs.writeFileSync(path.join(root, '.codex/config.toml'), '');
fs.writeFileSync(path.join(local, 'cli.json'), JSON.stringify({codex: process.execPath, claude: process.execPath}));
fs.writeFileSync(path.join(local, 'settings.json'), JSON.stringify({agentHosts: false}));
fs.writeFileSync(path.join(local, 'remote-config.json'), JSON.stringify({remoteMode: 'direct', directKey: 'test-direct-key', enabled: false}));
fs.copyFileSync(process.execPath, path.join(local, 'cloudflared.exe'));
fs.writeFileSync(path.join(local, 'tunnel'), `
const fs=require('node:fs');
const log=process.argv[process.argv.indexOf('--logfile')+1];
fs.appendFileSync(${JSON.stringify(path.join(local, 'fake-starts.txt'))},process.pid+'\\n');
setTimeout(()=>fs.appendFileSync(log,'INF |  https://kept-dorm-tunnel-'+process.pid+'.trycloudflare.com  |\\n'),300);
setInterval(()=>{},60000);
`);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(250); }
  throw Error('Timed out: ' + label + '\n' + read('remote-connection.log'));
}
const read = name => { try { return fs.readFileSync(path.join(local, name), 'utf8'); } catch { return ''; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const {port} = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function main() {
  const port = await freePort();
  const env = {...process.env, ROOM_PORT: String(port), AGENT_ROOM_PROJECT: root, USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home')};
  delete env.AGENT_ROOM_NO_BACKGROUND; delete env.OneDrive; delete env.OneDriveConsumer; delete env.OneDriveCommercial;
  const startHub = (extraEnv = {}) => spawn(process.execPath, [path.join(root, 'hub.cjs')], {cwd: root, env: {...env, ...extraEnv}, stdio: 'ignore', windowsHide: true});
  let hub = startHub(), tunnelPid = 0;
  try {
    const state1 = JSON.parse(await until(() => /"url"/.test(read('direct-tunnel.json')) && read('direct-tunnel.json'), 'first tunnel issued'));
    tunnelPid = state1.pid;
    assert.match(state1.url, /^https:\/\/kept-dorm-tunnel-\d+\.trycloudflare\.com$/);
    assert.equal(state1.port, port);
    const config = JSON.parse(read('hub.json'));
    const exited = new Promise(resolve => hub.once('exit', resolve));
    const reply = await fetch(config.url + '/shutdown_for_update', {method: 'POST', headers: {Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json'}, body: '{}'});
    assert.equal(reply.status, 200);
    await exited;
    assert.ok(alive(tunnelPid), 'the tunnel must outlive an update restart');
    assert.equal(JSON.parse(read('direct-tunnel.json')).url, state1.url);

    hub = startHub({AGENT_ROOM_TUNNEL_CHECK_MS: '600', AGENT_ROOM_INTERNET_PROBE: config.url + '/health'});
    await until(() => /터널 이어 쓰기/.test(read('remote-connection.log')), 'second hub adopts the tunnel');
    assert.equal(read('fake-starts.txt').trim().split('\n').length, 1, 'no second quick tunnel was requested');
    assert.ok(read('remote-connection.log').includes(state1.url.slice(8)));

    // Regression (seq 7643): when an adopted tunnel fails external health checks 3 times, killing it must call onTunnelGone
    // and actually spawn a fresh tunnel instead of looping on the dead PID forever.
    await until(() => /터널 재시작/.test(read('remote-connection.log')), 'adopted tunnel triggers restart after 3 failures');
    const state2 = JSON.parse(await until(() => {
      const raw = read('direct-tunnel.json');
      try { const s = JSON.parse(raw); return s?.pid && s.pid !== tunnelPid && s.url !== state1.url ? raw : ''; } catch { return ''; }
    }, 'fresh tunnel replaces dead adopted tunnel'));
    assert.ok(!alive(tunnelPid), 'dead adopted tunnel process was killed');
    assert.ok(alive(state2.pid), 'replacement tunnel process is running');
    assert.equal(read('fake-starts.txt').trim().split('\n').length, 2, 'exactly one replacement tunnel was spawned');
    console.log('Passed: direct tunnel kept across an update restart, adopted by the next hub, and cleanly replaced when the adopted tunnel fails.');
  } finally {
    if (hub.exitCode === null) { const done = new Promise(resolve => hub.once('exit', resolve)); hub.kill(); await done; }
    for (const pid of read('fake-starts.txt').trim().split('\n').map(Number).filter(Boolean)) try { process.kill(pid); } catch {}
    await sleep(500);
    try { removeTempRoot(root); } catch {}
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

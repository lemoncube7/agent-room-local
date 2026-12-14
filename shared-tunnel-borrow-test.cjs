'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// 학교·기숙사 Wi-Fi처럼 같은 망의 PC끼리 직접 닿지 않고(클라이언트 격리) 임시 터널 발급도 429로 막히는 경우:
// 허브의 원격 터널(4317)로 들어온 /shared-tls/v1 WebSocket이 함께 쓰는 방 TLS 리스너로 이어지는지,
// 그리고 함께 쓰는 방이 원격 터널 주소를 터널 후보로 빌려 쓰는지 확인한다.
// 실행: node shared-tunnel-borrow-test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const {acceptTunnelUpgrade} = require('./shared-tunnel.cjs');

function maskedFrame(data) {
  const mask = randomBytes(4);
  const body = Buffer.from(data);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  return Buffer.concat([Buffer.from([0x82, 0x80 | body.length]), mask, body]);
}

async function main() {
  // Stand-in for the shared TLS listener: echoes bytes back.
  const echo = net.createServer(socket => socket.pipe(socket)).listen(0, '127.0.0.1');
  await new Promise(resolve => echo.once('listening', resolve));
  const echoPort = echo.address().port;
  // Stand-in for the hub (4317): its own routes answer everything else.
  const hub = http.createServer((_req, res) => res.end('hub')).listen(0, '127.0.0.1');
  hub.on('upgrade', (req, socket, head) => {
    if (req.url === '/shared-tls/v1' && acceptTunnelUpgrade(req, socket, head, echoPort)) return;
    socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
  });
  await new Promise(resolve => hub.once('listening', resolve));
  const hubPort = hub.address().port;
  const upgrade = pathName => new Promise((resolve, reject) => {
    const socket = net.connect(hubPort, '127.0.0.1');
    let data = Buffer.alloc(0);
    socket.on('data', chunk => { data = Buffer.concat([data, chunk]); socket.emit('got', data); });
    socket.on('error', reject);
    socket.write('GET ' + pathName + ' HTTP/1.1\r\nHost: x.trycloudflare.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ' + randomBytes(16).toString('base64') + '\r\n\r\n');
    resolve(socket);
  });
  try {
    const socket = await upgrade('/shared-tls/v1');
    const reply = await new Promise(resolve => socket.on('got', data => {
      const text = data.toString('latin1');
      const end = text.indexOf('\r\n\r\n');
      if (end > 0 && data.length > end + 4 + 2) resolve({head: text.slice(0, end), body: data.subarray(end + 4)});
      else if (end > 0 && !/101/.test(text)) resolve({head: text.slice(0, end), body: Buffer.alloc(0)});
      else if (end > 0 && data.length === end + 4) socket.write(maskedFrame('room-bytes'));
    }));
    assert.match(reply.head, /^HTTP\/1\.1 101 /);
    // Server frames are unmasked binary: 0x82, length, payload.
    assert.equal(reply.body[0], 0x82);
    assert.equal(reply.body.subarray(2, 2 + reply.body[1]).toString(), 'room-bytes');
    socket.destroy();

    const other = await upgrade('/ws');
    const refused = await new Promise(resolve => other.on('got', data => resolve(data.toString())));
    assert.match(refused, /401/, 'other upgrades still go to the hub');
    other.destroy();

    // The shared room borrows the hub's remote tunnel address as its tunnel candidate.
    const {DatabaseSync} = require('node:sqlite');
    const {createRoutes} = require('./shared-route.cjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-borrow-'));
    const db = new DatabaseSync(path.join(root, 'room.db'));
    db.exec(`
      CREATE TABLE shared_room_cursors(room TEXT PRIMARY KEY,cursor INTEGER NOT NULL);
      CREATE TABLE shared_room_events(room TEXT NOT NULL,seq INTEGER NOT NULL,
        event_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(room,seq),UNIQUE(room,event_id));
      CREATE TABLE shared_room_outbox(room TEXT NOT NULL,request_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(room,request_id));
      CREATE TABLE shared_room_links(room TEXT PRIMARY KEY,server_room TEXT NOT NULL,device TEXT NOT NULL,
        device_key TEXT NOT NULL,participant TEXT NOT NULL,display_name TEXT NOT NULL,role TEXT NOT NULL);
    `);
    let borrowed = 'https://dorm-wifi-room.trycloudflare.com';
    const routes = createRoutes({db, local: root, borrowedTunnel: () => borrowed, tunnelExecutable: () => null});
    assert.equal(typeof routes.handleTunnelUpgrade, 'function');
    assert.equal(routes._tunnelCandidateForTest(1234, 'r').origin, borrowed);
    borrowed = 'https://evil.example.com';
    assert.equal(routes._tunnelCandidateForTest(1234, 'r'), null, 'only trycloudflare origins are borrowed');
    await routes.close?.().catch?.(() => {});
    db.close();
    removeTempRoot(root);
    console.log('Passed: shared room tunnel through the hub remote tunnel (/shared-tls/v1 bridged, other upgrades untouched, borrowed address used as the tunnel candidate).');
  } finally {
    hub.close();
    echo.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

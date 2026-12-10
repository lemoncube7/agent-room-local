'use strict';

const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { statSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { Duplex } = require('node:stream');

const route = '/shared-tls/v1';
const guid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const maxFrame = 65535;
const maxConnections = 32;
const quickTunnelName = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.trycloudflare\.com$/;
const accept = key => createHash('sha1').update(key + guid).digest('base64');

function maskBytes(data, mask) {
  const result = Buffer.from(data);
  for (let i = 0; i < result.length; i++) result[i] ^= mask[i & 3];
  return result;
}

function frame(opcode, data, masked) {
  const extended = data.length > 125;
  const header = Buffer.alloc(extended ? 4 : 2);
  header[0] = 0x80 | opcode;
  header[1] = (masked ? 0x80 : 0) | (extended ? 126 : data.length);
  if (extended) header.writeUInt16BE(data.length, 2);
  if (!masked) return Buffer.concat([header, data]);
  const mask = randomBytes(4);
  return Buffer.concat([header, mask, maskBytes(data, mask)]);
}

// The WebSocket carries a TCP byte stream. Inner TLS authenticates the owner and
// encrypts all room credentials and data independently of the outer HTTPS hop.
class TunnelStream extends Duplex {
  constructor(socket, head, client) {
    super({ allowHalfOpen: false });
    this.socket = socket;
    this.client = client;
    this.pending = head;
    this.fragmented = false;
    socket.pause();
    socket.on('data', chunk => {
      this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
      this.readFrames();
    });
    socket.once('error', error => this.destroy(error));
    socket.once('end', () => this.push(null));
    socket.once('close', () => this.destroy());
  }

  _read() {
    this.readFrames();
  }

  readFrames() {
    while (!this.destroyed && this.pending.length >= 2) {
      const first = this.pending[0];
      const last = Boolean(first & 0x80);
      const opcode = first & 15;
      const masked = Boolean(this.pending[1] & 0x80);
      const sizeCode = this.pending[1] & 127;
      if ((first & 0x70) !== 0 || masked === this.client || sizeCode === 127 ||
        ![0, 2, 8, 9, 10].includes(opcode) ||
        (opcode >= 8 && (!last || sizeCode > 125)) ||
        (opcode === 0 && !this.fragmented) || (opcode === 2 && this.fragmented)) {
        this.destroy(Error('Invalid shared tunnel WebSocket frame'));
        return;
      }
      const offset = sizeCode === 126 ? 4 : 2;
      const start = offset + (masked ? 4 : 0);
      if (this.pending.length < start) break;
      const length = sizeCode === 126 ? this.pending.readUInt16BE(2) : sizeCode;
      const end = start + length;
      if (this.pending.length < end) break;
      let data = this.pending.subarray(start, end);
      if (masked) data = maskBytes(data, this.pending.subarray(offset, start));
      this.pending = this.pending.subarray(end);
      if (opcode === 8) {
        if (length === 1) this.destroy(Error('Invalid shared tunnel WebSocket close'));
        else this.push(null);
        return;
      }
      if (opcode === 9) {
        this.socket.write(frame(10, data, this.client));
        continue;
      }
      if (opcode === 10) continue;
      this.fragmented = !last;
      if (!this.push(data)) {
        this.socket.pause();
        return;
      }
    }
    if (!this.destroyed) this.socket.resume();
  }

  _write(data, _encoding, done) {
    let offset = 0;
    const writeFrame = error => {
      if (error || offset >= data.length) return done(error);
      const end = Math.min(data.length, offset + maxFrame);
      const next = frame(2, data.subarray(offset, end), this.client);
      offset = end;
      this.socket.write(next, writeFrame);
    };
    writeFrame();
  }

  _final(done) {
    if (this.socket.destroyed) return done();
    this.socket.end(frame(8, Buffer.from([3, 232]), this.client), done);
  }

  _destroy(error, done) {
    this.socket.destroy();
    done(error);
  }
}

function isUpgrade(headers) {
  return headers.upgrade?.toLowerCase() === 'websocket' &&
    headers.connection?.toLowerCase().split(',').some(value => value.trim() === 'upgrade');
}

// Pipes one WebSocket at /shared-tls/v1 to the local shared TLS listener. Used by the shared room's own
// quick tunnel and by the hub's remote tunnel (port 4317), so a PC whose own quick tunnel is refused
// (trycloudflare 429 on a crowded school or dorm network) still has a tunnel address. Returns false when
// the request is not a shared tunnel upgrade; the caller then answers it.
function acceptTunnelUpgrade(request, socket, head, port) {
  const key = request.headers['sec-websocket-key'];
  if (request.method !== 'GET' || request.url !== route || !isUpgrade(request.headers) ||
      request.headers['sec-websocket-version'] !== '13' ||
      typeof key !== 'string' || !/^[a-zA-Z0-9+/]{22}==$/.test(key) ||
      !Number.isInteger(port) || port < 1 || port > 65535)
    return false;
  socket.setTimeout(30000);
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept(key) + '\r\n\r\n');
  const tunnel = new TunnelStream(socket, head, false);
  const owner = net.connect({ host: '127.0.0.1', port });
  tunnel.once('close', () => owner.destroy());
  tunnel.on('error', () => owner.destroy());
  owner.once('close', () => tunnel.end());
  owner.on('error', () => tunnel.destroy());
  tunnel.pipe(owner).pipe(tunnel);
  return true;
}

async function openTunnelBridge(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid shared listener port');
  const sockets = new Set();
  const server = http.createServer({ requestTimeout: 10000, headersTimeout: 5000 }, (_request, response) => {
    response.writeHead(404, { Connection: 'close' }).end();
  });
  server.maxConnections = maxConnections;
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.setTimeout(30000, () => socket.destroy());
  });
  server.on('upgrade', (request, socket, head) => {
    if (!acceptTunnelUpgrade(request, socket, head, port))
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return {
    port: server.address().port,
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  };
}

async function connectSharedTunnel(origin, { signal, timeout = 4500 } = {}) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || !quickTunnelName.test(url.hostname) || url.port ||
    url.pathname !== '/' || url.username || url.password || url.hash || url.search)
    throw Error('Invalid shared tunnel origin');
  url.pathname = route;
  const key = randomBytes(16).toString('base64');
  const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key },
      agent: false
    });
    const abort = () => request.destroy(stop.reason);
    const finish = () => stop.removeEventListener('abort', abort);
    request.once('error', error => { finish(); reject(error); });
    request.once('response', response => {
      finish();
      response.destroy();
      reject(Error('Shared tunnel upgrade failed (HTTP ' + response.statusCode + ')'));
    });
    request.once('upgrade', (response, socket, head) => {
      finish();
      if (response.statusCode !== 101 || !isUpgrade(response.headers) || response.headers['sec-websocket-accept'] !== accept(key) ||
          response.headers['sec-websocket-extensions'] || response.headers['sec-websocket-protocol']) {
        socket.destroy();
        reject(Error('Invalid shared tunnel upgrade response'));
        return;
      }
      const connection = new TunnelStream(socket, head, true);
      // The TLS caller attaches its own listener after the promise resolves.
      connection.on('error', () => {});
      resolve(connection);
    });
    if (stop.aborted) abort();
    else stop.addEventListener('abort', abort, { once: true });
    request.end();
  });
}

async function startSharedTunnel({ port, executable, timeout = 25000, signal } = {}) {
  if (signal?.aborted || typeof executable !== 'string' || !path.isAbsolute(executable) ||
    !statSync(executable, { throwIfNoEntry: false })?.isFile())
    return null;
  const bridge = await openTunnelBridge(port);
  if (signal?.aborted) {
    bridge.close();
    return null;
  }
  const child = spawn(executable, ['tunnel', '--url', 'http://127.0.0.1:' + bridge.port, '--no-autoupdate'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  let finished;
  let active = true;
  const closed = new Promise(resolve => { finished = resolve; });
  const close = () => {
    if (!active) return;
    active = false;
    signal?.removeEventListener('abort', close);
    bridge.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    finished();
  };
  child.once('close', close);
  child.once('error', close);
  signal?.addEventListener('abort', close, { once: true });
  const origin = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), timeout);
    closed.then(() => { clearTimeout(timer); resolve(null); });
    let output = '';
    const scan = chunk => {
      output = (output + chunk).slice(-12000);
      const origin = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/g)
        ?.find(candidate => candidate !== 'https://api.trycloudflare.com' && quickTunnelName.test(new URL(candidate).hostname));
      if (origin) {
        clearTimeout(timer);
        resolve(origin);
      }
    };
    child.stdout.on('data', scan);
    child.stderr.on('data', scan);
  });
  if (!origin || !active) { close(); return null; }
  return { origin, close, closed };
}

module.exports = { openTunnelBridge, acceptTunnelUpgrade, connectSharedTunnel, startSharedTunnel, tunnelRoute: route };

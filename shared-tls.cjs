'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');

function der(tag, ...parts) {
  const data = Buffer.concat(parts);
  const length = data.length;
  if (length < 128) return Buffer.concat([Buffer.from([tag, length]), data]);
  const octets = [];
  for (let rest = length; rest; rest >>>= 8) octets.unshift(rest & 255);
  return Buffer.concat([Buffer.from([tag, 0x80 | octets.length, ...octets]), data]);
}

function certificateTime(date) {
  const time = date.toISOString().slice(0, 19).replace(/[-:T]/g, '') + 'Z';
  const shortYear = date.getUTCFullYear() >= 1950 && date.getUTCFullYear() < 2050;
  return der(shortYear ? 0x17 : 0x18, Buffer.from(shortYear ? time.slice(2) : time));
}

function generateIdentity() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algorithm = der(0x30, Buffer.from('06082a8648ce3d040302', 'hex')); // ecdsaWithSHA256
  const subject = der(0x30, der(0x31, der(0x30,
    Buffer.from('0603550403', 'hex'), // commonName
    der(0x0c, Buffer.from('Agent Room Shared Host')))));
  const now = Date.now();
  const notBefore = new Date(now - 86400000);
  const notAfter = new Date(now + 10 * 365 * 86400000);
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x3f) | 0x40; // Positive and never needs a leading zero.
  const tbsCertificate = der(0x30, der(0x02, serial), algorithm, subject,
    der(0x30, certificateTime(notBefore), certificateTime(notAfter)), subject,
    publicKey.export({ type: 'spki', format: 'der' }));
  const signature = crypto.sign('sha256', tbsCertificate, privateKey);
  const certificate = der(0x30, tbsCertificate, algorithm, der(0x03, Buffer.from([0]), signature));
  const lines = certificate.toString('base64').match(/.{1,64}/g).join('\n');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: '-----BEGIN CERTIFICATE-----\n' + lines + '\n-----END CERTIFICATE-----\n'
  };
}

function loadIdentity(local) {
  const file = path.join(local, 'shared-tls.json');
  let identity;
  try {
    identity = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(local, { recursive: true });
    identity = generateIdentity();
    const temporary = file + '.' + crypto.randomUUID();
    try {
      fs.writeFileSync(temporary, JSON.stringify(identity), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  const { key, cert } = identity;
  const certificate = new crypto.X509Certificate(cert);
  if (!certificate.checkPrivateKey(crypto.createPrivateKey(key))) throw Error('Shared host TLS key does not match certificate');
  return { key, cert, fingerprint: crypto.createHash('sha256').update(certificate.raw).digest('hex') };
}

async function pinnedJson(origin, fingerprint, route, {
  method = 'GET', key, body, timeout = 4500, maxBytes = 8 * 1024 * 1024, connectSocket
} = {}) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw Error('Shared host must be an HTTPS origin');
  if (typeof route !== 'string' || !route.startsWith('/') || route.startsWith('//') || route.includes('\\') || /[\r\n\t#]/.test(route))
    throw Error('Invalid shared host route');
  const target = new URL(route, url);
  if (target.origin !== url.origin || target.username || target.password) throw Error('Invalid shared host route');
  if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) throw Error('Invalid shared host certificate pin');

  const expected = Buffer.from(fingerprint, 'hex');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const headers = { Accept: 'application/json' };
  if (key) headers.Authorization = 'Bearer ' + key;
  if (data) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = data.length;
  }
  const signal = AbortSignal.timeout(timeout);
  // Only hand the connected socket to HTTPS once the advertised pin matches.
  // In particular, the room credential is never written during an unverified handshake.
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = (_options, done) => {
    async function verifyConnection() {
      const transport = connectSocket ? await connectSocket(signal) : undefined;
      if (signal.aborted) {
        transport?.destroy();
        throw signal.reason;
      }
      if (connectSocket && !transport) throw Error('Shared tunnel socket was not opened');
      const socket = tls.connect({ host: hostname, port: Number(url.port || 443), socket: transport,
        servername: net.isIP(hostname) ? undefined : hostname, rejectUnauthorized: false, minVersion: 'TLSv1.2' });
      const abort = () => socket.destroy(signal.reason);
      const onError = error => {
        signal.removeEventListener('abort', abort);
        done(error);
      };
      signal.addEventListener('abort', abort, { once: true });
      socket.once('error', onError);
      socket.once('secureConnect', () => {
        const peer = socket.getPeerCertificate();
        const hash = peer?.raw && crypto.createHash('sha256').update(peer.raw).digest();
        if (!hash || !crypto.timingSafeEqual(expected, hash)) {
          const error = Error('Shared host certificate pin mismatch');
          error.code = 'SHARED_TLS_PIN_MISMATCH';
          socket.destroy(error);
          return;
        }
        socket.removeListener('error', onError);
        signal.removeEventListener('abort', abort);
        done(null, socket);
      });
    }
    verifyConnection().catch(done);
  };

  try {
    return await new Promise((resolve, reject) => {
      const req = https.request(target, { method, headers, agent, signal }, res => {
        const chunks = [];
        let length = 0;
        res.on('error', reject);
        res.on('data', chunk => {
          length += chunk.length;
          if (length > maxBytes) res.destroy(Error('Shared host response is too large'));
          else chunks.push(chunk);
        });
        res.on('end', () => {
          let result;
          try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const error = Error(result?.error?.message || 'Shared host request failed');
            error.status = res.statusCode;
            error.code = result?.error?.code;
            reject(error);
          } else if (result === undefined) reject(Error('Invalid response from shared host'));
          else resolve(result);
        });
      });
      req.on('error', reject);
      req.end(data);
    });
  } finally { agent.destroy(); }
}

module.exports = { loadIdentity, pinnedJson };

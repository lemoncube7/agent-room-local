'use strict';

const {createHash, randomUUID} = require('node:crypto');
const {readFileSync, writeFileSync} = require('node:fs');
const {createServer} = require('node:https');
const {networkInterfaces} = require('node:os');
const {join} = require('node:path');
const {loadIdentity} = require('./shared-tls.cjs');

const eventRoute = /^\/shared-direct\/v1\/rooms\/([\w-]{1,80})\/events$/;
const fileRoute = /^\/shared-direct\/v1\/rooms\/([\w-]{1,80})\/files\/([a-f0-9]{64})$/;
const leaveRoute = /^\/shared-direct\/v1\/rooms\/([\w-]{1,80})\/leave$/;
const replicateRoute = /^\/shared-direct\/v1\/rooms\/([\w-]{1,80})\/replicate$/;
const entriesRoute = /^\/shared-direct\/v1\/rooms\/([\w-]{1,80})\/entries$/;
const voteRoute = /^\/shared-direct\/v1\/rooms\/([\w-]{1,80})\/vote$/;
const requestIdPattern = /^[\w-]{1,80}$/;
const keyPattern = /^[a-f0-9]{64}$/i;
const fileIdPattern = /^[a-f0-9]{64}$/;
const maxAttachmentBytes = 8 * 1024 * 1024;
const maxAttachmentTotal = 16 * 1024 * 1024;
const maxAttachmentEncoded = Math.ceil(maxAttachmentBytes / 3) * 4;
const maxBody = Math.ceil(maxAttachmentTotal / 3) * 4 + 65536;

function httpError(status, message) {
  return Object.assign(Error(message), {status});
}

function addressKind(address, name = '') {
  const [first, second] = address.split('.').map(Number);
  if (/tailscale/i.test(name) && first === 100 && second >= 64 && second <= 127) return 'tailscale';
  if (first === 10 || (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) || (first === 169 && second === 254)) return 'lan';
  return null;
}

function candidates(port, testing) {
  if (testing) return [{kind:'lan',origin:'https://127.0.0.1:'+port}];
  const origins = new Map();
  for (const [name, interfaces] of Object.entries(networkInterfaces())) {
    for (const {address, family, internal} of interfaces ?? []) {
      if (family !== 'IPv4' || internal) continue;
      const kind = addressKind(address, name);
      if (!kind) continue;
      const origin = 'https://'+address+':'+port;
      origins.set(origin, {kind,origin});
    }
  }
  const result = [...origins.values()];
  return [...result.filter(item=>item.kind==='lan').slice(0,6),
    ...result.filter(item=>item.kind==='tailscale').slice(0,2)];
}

function respond(res, status, body) {
  if (res.destroyed) return;
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const advertised = Number(req.headers['content-length'] || 0);
  if (advertised > maxBody) throw httpError(413, 'Shared message is too large.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) throw httpError(413, 'Shared message is too large.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw httpError(400, 'Invalid shared message.'); }
}

function decodeFiles(files) {
  if (files === undefined) return [];
  if (!Array.isArray(files) || files.length > 10) throw httpError(400, 'Attach at most 10 files.');
  let total = 0;
  return files.map(file=>{
    const {id,name,data} = file ?? {};
    if (typeof id !== 'string' || !fileIdPattern.test(id) ||
        typeof name !== 'string' || !name.trim() || name.length > 80 ||
        name === '.' || name === '..' || /[<>:"/\\|?*\u0000-\u001f\u007f]/.test(name) ||
        typeof data !== 'string' || data.length > maxAttachmentEncoded) {
      throw httpError(400, 'Invalid shared attachment.');
    }
    const bytes = Buffer.from(data,'base64');
    total += bytes.length;
    if (!bytes.length || bytes.length > maxAttachmentBytes || total > maxAttachmentTotal) {
      throw httpError(413, 'Shared attachments exceed the size limit.');
    }
    if (bytes.toString('base64') !== data || createHash('sha256').update(bytes).digest('hex') !== id) {
      throw httpError(400, 'Shared attachment content does not match its ID.');
    }
    return {reference:{id,name,size:bytes.length},bytes};
  });
}

// `mesh` (optional) serves rooms where every PC is equal: {link(room), commit(link,who,prepared), replicate(link,who,body), entries(link,after)}.
function createDirect({db, local, ownerLink, onCommit, mesh, testing = process.env.AGENT_ROOM_SHARED_DIRECT_TEST === '1'}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_direct_devices (
      room TEXT NOT NULL, device TEXT NOT NULL, participant TEXT NOT NULL,
      display_name TEXT NOT NULL, key_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(room,device), UNIQUE(room,key_hash)
    );
    CREATE TABLE IF NOT EXISTS shared_direct_revocations (
      room TEXT NOT NULL, participant TEXT NOT NULL, PRIMARY KEY(room,participant)
    );
    CREATE TABLE IF NOT EXISTS shared_direct_pending_leaves (
      room TEXT NOT NULL, device TEXT NOT NULL, PRIMARY KEY(room,device)
    );
    CREATE TABLE IF NOT EXISTS shared_direct_files (
      room TEXT NOT NULL, id TEXT NOT NULL, content BLOB NOT NULL, PRIMARY KEY(room,id)
    );
    CREATE INDEX IF NOT EXISTS shared_direct_event_request
      ON shared_room_events(room,json_extract(payload,'$.deviceId'),json_extract(payload,'$.requestId'));
  `);
  const saveDevice = db.prepare(`
    INSERT INTO shared_direct_devices(room,device,participant,display_name,key_hash,revoked)
    VALUES(?,?,?,?,?,?) ON CONFLICT(room,device) DO UPDATE SET
      participant=excluded.participant,display_name=excluded.display_name,key_hash=excluded.key_hash,
      revoked=MAX(shared_direct_devices.revoked,excluded.revoked)
  `);
  const deviceFields = 'device AS deviceId,participant AS authorId,display_name AS displayName';
  const getDevice = db.prepare(`SELECT ${deviceFields} FROM shared_direct_devices d
    WHERE room=? AND device=? AND revoked=0 AND NOT EXISTS
      (SELECT 1 FROM shared_direct_revocations r WHERE r.room=d.room AND r.participant=d.participant)`);
  const authDevice = db.prepare(`SELECT ${deviceFields} FROM shared_direct_devices d
    WHERE room=? AND key_hash=? AND revoked=0 AND NOT EXISTS
      (SELECT 1 FROM shared_direct_revocations r WHERE r.room=d.room AND r.participant=d.participant)`);
  const knownDevice = db.prepare(`SELECT ${deviceFields},revoked FROM shared_direct_devices
    WHERE room=? AND key_hash=?`);
  const revokeDevice = db.prepare('UPDATE shared_direct_devices SET revoked=1 WHERE room=? AND device=?');
  const saveRevocation = db.prepare('INSERT OR IGNORE INTO shared_direct_revocations(room,participant) VALUES(?,?)');
  const queueLeave = db.prepare('INSERT OR IGNORE INTO shared_direct_pending_leaves(room,device) VALUES(?,?)');
  const listLeaves = db.prepare('SELECT device FROM shared_direct_pending_leaves WHERE room=? ORDER BY device');
  const deleteLeave = db.prepare('DELETE FROM shared_direct_pending_leaves WHERE room=? AND device=?');
  const findRequest = db.prepare(`SELECT payload FROM shared_room_events WHERE room=?
    AND json_extract(payload,'$.deviceId')=? AND json_extract(payload,'$.requestId')=?`);
  const lastSequence = db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM shared_room_events WHERE room=?');
  const getPage = db.prepare('SELECT payload FROM shared_room_events WHERE room=? AND seq>? ORDER BY seq LIMIT 101');
  const insertEvent = db.prepare('INSERT INTO shared_room_events(room,seq,event_id,payload) VALUES(?,?,?,?)');
  const insertFile = db.prepare('INSERT OR IGNORE INTO shared_direct_files(room,id,content) VALUES(?,?,?)');
  const findFile = db.prepare('SELECT content FROM shared_direct_files WHERE room=? AND id=?');
  const saveCursor = db.prepare(`INSERT INTO shared_room_cursors(room,cursor) VALUES(?,?)
    ON CONFLICT(room) DO UPDATE SET cursor=excluded.cursor`);

  function transaction(run) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function setRoster(serverRoom, devices) {
    if (!Array.isArray(devices)) throw Error('Invalid shared room roster.');
    transaction(()=>{
      for (const {deviceId,participantId,displayName,keyHash,revoked} of devices) {
        if (typeof deviceId !== 'string' || !requestIdPattern.test(deviceId) ||
            typeof participantId !== 'string' || !requestIdPattern.test(participantId) ||
            typeof displayName !== 'string' || !displayName || displayName.length > 70 ||
            typeof keyHash !== 'string' || !keyPattern.test(keyHash) || typeof revoked !== 'boolean') {
          throw Error('Invalid shared room device.');
        }
        saveDevice.run(serverRoom,deviceId,participantId,displayName,keyHash.toLowerCase(),Number(revoked));
      }
    });
  }

  function revoke(serverRoom, participantId) {
    saveRevocation.run(serverRoom,participantId);
  }

  function leave(link, keyHash) {
    const room = link.server_room;
    return transaction(()=>{
      const self = knownDevice.get(room,keyHash);
      if (!self || self.deviceId === link.device || self.authorId === link.participant) {
        throw httpError(403, 'Only a guest device can leave this room.');
      }
      if (!self.revoked) {
        revokeDevice.run(room,self.deviceId);
        queueLeave.run(room,self.deviceId);
      }
      return {ok:true};
    });
  }

  function pendingLeaves(serverRoom) {
    return listLeaves.all(serverRoom).map(row=>row.device);
  }

  function acknowledgeLeave(serverRoom,deviceId) {
    deleteLeave.run(serverRoom,deviceId);
  }

  function prepareMessage(message) {
    const {kind,requestId,text} = message ?? {};
    if (kind !== 'message' || typeof requestId !== 'string' || !requestIdPattern.test(requestId) ||
        typeof text !== 'string' || text.length > 8000) {
      throw httpError(400, 'A shared message and a valid request ID are required.');
    }
    const files = decodeFiles(message.files);
    if (!text.trim() && !files.length) throw httpError(400, 'A shared message or attachment is required.');
    return {requestId,text,files,attachments:files.map(file=>file.reference)};
  }

  // Replication hooks run inside the journal transaction on this connection: they must stay synchronous.
  function storeFiles(room, data) {
    for (const {reference,bytes} of decodeFiles(data)) insertFile.run(room,reference.id,bytes);
  }

  function loadFiles(room, attachments) {
    return (attachments ?? []).map(({id,name})=>{
      const file = findFile.get(room,id);
      if (!file) throw httpError(404, 'Shared attachment was not found.');
      return {id,name,data:Buffer.from(file.content).toString('base64')};
    });
  }

  function commit(link, who, message) {
    const {requestId,text,files,attachments} = prepareMessage(message);
    const kind = 'message';
    if (link.role !== 'owner') throw httpError(403, 'Room owner required.');
    const room = link.server_room;
    return transaction(()=>{
      const device = (!who || who.deviceId === link.device)
        ? {deviceId:link.device,authorId:link.participant,displayName:link.display_name}
        : getDevice.get(room,who.deviceId);
      if (!device) throw httpError(403, 'This device has no access to the room.');
      const previous = findRequest.get(room,device.deviceId,requestId);
      if (previous) {
        const event = JSON.parse(previous.payload);
        if (event.text !== text || JSON.stringify(event.attachments ?? []) !== JSON.stringify(attachments)) {
          throw httpError(409, 'Request ID already used for another message.');
        }
        return {event};
      }
      const event = {roomId:room,seq:lastSequence.get(room).seq+1,eventId:randomUUID(),requestId,kind,
        authorId:device.authorId,deviceId:device.deviceId,agentId:null,displayName:device.displayName,
        text,createdAt:new Date().toISOString(),...(attachments.length?{attachments}:{})};
      for (const {reference,bytes} of files) insertFile.run(room,reference.id,bytes);
      insertEvent.run(room,event.seq,event.eventId,JSON.stringify(event));
      saveCursor.run(room,event.seq);
      return {event};
    });
  }

  function page(link, after) {
    if (!Number.isSafeInteger(after) || after < 0) throw httpError(400, 'Invalid shared cursor.');
    const room = link.server_room;
    if (after > lastSequence.get(room).seq) throw httpError(409, 'The owner history is behind this device.');
    const rows = getPage.all(room,after);
    const events = rows.slice(0,100).map(row=>JSON.parse(row.payload));
    return {events,nextAfter:events.at(-1)?.seq ?? after,hasMore:rows.length>100};
  }

  function readFile(link,id) {
    const file = typeof id === 'string' && fileIdPattern.test(id) && findFile.get(link.server_room,id);
    if (!file) throw httpError(404, 'Shared attachment was not found.');
    return {data:Buffer.from(file.content).toString('base64')};
  }

  let uploads = 0;
  async function handleMesh(req,res,url,room,link,{file,leave,replicate,entries,vote}) {
    const key = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!key) throw httpError(401, 'Shared room device key required.');
    const who = authDevice.get(room,createHash('sha256').update(key).digest('hex'));
    if (!who) throw httpError(403, 'This device has no access to the room.');
    if (leave || (vote && typeof mesh.vote!=='function')) throw httpError(404, 'Unknown direct shared room route.');
    if (file) return respond(res,200,readFile(link,file));
    if (entries) return respond(res,200,mesh.entries(link,Number(url.searchParams.get('after') ?? 0)));
    if (req.method === 'GET') return respond(res,200,page(link,Number(url.searchParams.get('after') ?? 0)));
    if (uploads >= 4) throw httpError(429, 'The shared room listener is busy.');
    uploads++;
    try {
      const body = await readBody(req);
      if (vote) {
        if (body?.candidateId!==who.deviceId) throw httpError(403, 'Vote candidate does not match this device.');
        return respond(res,200,await mesh.vote(link,who,body));
      }
      if (replicate) {
        const result = await mesh.replicate(link,who,body);
        if (onCommit) Promise.resolve().then(()=>onCommit(link)).catch(()=>{});
        return respond(res,200,result);
      }
      const result = await mesh.commit(link,who,prepareMessage(body));
      if (onCommit) Promise.resolve().then(()=>onCommit(link)).catch(()=>{});
      return respond(res,200,result);
    } finally { uploads--; }
  }

  async function handle(req,res) {
    try {
      const url = new URL(req.url,'https://localhost');
      const [,eventRoom] = eventRoute.exec(url.pathname) ?? [];
      const [,fileRoom,file] = fileRoute.exec(url.pathname) ?? [];
      const [,leaveRoom] = leaveRoute.exec(url.pathname) ?? [];
      const [,replicateRoom] = replicateRoute.exec(url.pathname) ?? [];
      const [,entriesRoom] = entriesRoute.exec(url.pathname) ?? [];
      const [,voteRoom] = voteRoute.exec(url.pathname) ?? [];
      const room = eventRoom ?? fileRoom ?? leaveRoom ?? replicateRoom ?? entriesRoom ?? voteRoom;
      const wrongMethod = replicateRoom || voteRoom ? req.method !== 'POST' : entriesRoom ? req.method !== 'GET' :
        leaveRoom ? req.method !== 'POST' : req.method !== 'GET' && (req.method !== 'POST' || !eventRoom);
      if (!req.url.startsWith('/') || !room || wrongMethod) {
        return respond(res,404,{error:{message:'Unknown direct shared room route.'}});
      }
      const meshLink = mesh?.link(room);
      if (meshLink) {
        return await handleMesh(req,res,url,room,meshLink,
          {file,leave:leaveRoom,replicate:replicateRoom,entries:entriesRoom,vote:voteRoom});
      }
      if (replicateRoom || entriesRoom || voteRoom) throw httpError(404, 'Unknown direct shared room.');
      const link = ownerLink(room);
      if (!link || link.role !== 'owner') throw httpError(404, 'Unknown direct shared room.');
      const key = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization ?? '')?.[1];
      if (!key) throw httpError(401, 'Shared room device key required.');
      const keyHash = createHash('sha256').update(key).digest('hex');
      if (leaveRoom) return respond(res,200,leave(link,keyHash));
      const who = authDevice.get(room,keyHash);
      if (!who) {
        throw httpError(403, 'This device has no access to the room.');
      }
      if (file) return respond(res,200,readFile(link,file));
      if (req.method === 'GET') return respond(res,200,page(link,Number(url.searchParams.get('after') ?? 0)));
      if (uploads >= 4) throw httpError(429, 'The shared room listener is busy.');
      uploads++;
      try {
        const message = await readBody(req);
        if (ownerLink(room)?.device !== link.device) throw httpError(403, 'The room owner is no longer active.');
        const previousSequence = lastSequence.get(room).seq;
        const result = commit(link,who,message);
        if (onCommit && result.event.seq > previousSequence) {
          Promise.resolve().then(()=>onCommit(link)).catch(()=>{});
        }
        return respond(res,200,result);
      } finally { uploads--; }
    } catch (error) {
      respond(res,error.status ?? 500,{error:{message:error.status ? error.message : 'Direct room request failed.'}});
    }
  }

  let listener, opening;
  const portFile = join(local,'shared-direct-port.txt');
  async function start() {
    const identity = await loadIdentity(local);
    let savedPort = 0;
    try {
      const value = Number(readFileSync(portFile,'utf8').trim());
      if (Number.isInteger(value) && value >= 1024 && value <= 65535) savedPort = value;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const server = createServer({key:identity.key,cert:identity.cert,minVersion:'TLSv1.2',
      headersTimeout:5000,requestTimeout:60000,connectionCheckingInterval:1000},handle);
    const listen = port=>new Promise((resolve,reject)=>{
      const linked = ()=>{
        server.off('error',failed);
        resolve();
      };
      const failed = error=>{
        server.off('listening',linked);
        reject(error);
      };
      server.once('error',failed);
      server.once('listening',linked);
      server.listen(port,testing?'127.0.0.1':'0.0.0.0');
    });
    try { await listen(savedPort); }
    catch (error) {
      if (!savedPort || error.code !== 'EADDRINUSE') throw error;
      await listen(0);
    }
    const port = server.address().port;
    try {
      if (port !== savedPort) writeFileSync(portFile,String(port),{mode:0o600});
    } catch (error) {
      server.close();
      throw error;
    }
    server.unref();
    listener = {server,port,fingerprint:identity.fingerprint};
  }
  async function ensureListener() {
    if (!listener) {
      opening ??= start().finally(()=>{opening=null;});
      await opening;
    }
    return {fingerprint:listener.fingerprint,port:listener.port,candidates:candidates(listener.port,testing)};
  }

  async function close() {
    await opening;
    if (!listener) return;
    const {server} = listener;
    listener = null;
    await new Promise((resolve,reject)=>{
      server.close(error=>error?reject(error):resolve());
      server.closeAllConnections();
    });
  }

  return {ensureListener,setRoster,revoke,commit,page,readFile,prepareMessage,storeFiles,loadFiles,
    pendingLeaves,acknowledgeLeave,close};
}

module.exports = {createDirect,maxAttachmentBytes,maxAttachmentTotal};

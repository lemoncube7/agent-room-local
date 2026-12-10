'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash,randomUUID} = require('node:crypto');
const sync = require('./shared-sync.cjs');
const {createSharedConsensus} = require('./shared-consensus.cjs');
const {createReplicationJournal} = require('./shared-replication.cjs');
const {createDirect} = require('./shared-direct.cjs');
const {createCutoverStore} = require('./shared-cutover.cjs');
const {pinnedJson} = require('./shared-tls.cjs');
const {startSharedTunnel,connectSharedTunnel,acceptTunnelUpgrade} = require('./shared-tunnel.cjs');
const {ensureSharedCloudflared} = require('./shared-cloudflared.cjs');

const refreshMs = 15000;
const terminal = error => [401, 403, 409].includes(error.status);
const priority = ['lan', 'tunnel'];
const fileLimit = 8 * 1024 * 1024;
const digest = content => createHash('sha256').update(content).digest('hex');

function packFiles(items) {
  if (!Array.isArray(items) || items.length>10) throw Error('파일은 한 번에 10개까지 첨부할 수 있어요.');
  let size=0;
  return items.map(item=>{
    const name=(path.basename(String(item?.name||'')).replace(/[^\w.\-\u3131-\uD7A3 ]+/g,'_').trim()||'file').slice(0,80);
    const content=Buffer.from(typeof item?.data==='string'?item.data:'','base64');
    size+=content.length;
    if (!content.length || size>fileLimit) throw Error('공유 방의 첨부 파일은 한 번에 총 8MB까지 보낼 수 있어요.');
    return {id:digest(content),name,data:content.toString('base64')};
  });
}

const meshCommitMs = 8000;
const httpError = (status, message, code) => Object.assign(Error(message), {status, ...(code ? {code} : {})});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// mesh=true: every PC is equal. The first PC online becomes the hub through the Site lease and epoch,
// commits need a majority of live PCs, and a single PC keeps a recovery copy on the Site.
function createRoutes({db, local, uploads=path.join(local,'uploads'), tunnelExecutable=()=>null,
  borrowedTunnel=()=>null, prepareTunnel=false, mesh:meshOn=false, pcVoting=null, notify = () => {}}) {
  db.exec(`CREATE TABLE IF NOT EXISTS shared_direct_hosts (
    room TEXT PRIMARY KEY, metadata TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS shared_mesh_rooms (room TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS shared_direct_revokes (
    room TEXT NOT NULL, participant TEXT NOT NULL, PRIMARY KEY(room,participant)
  );
  CREATE TABLE IF NOT EXISTS shared_direct_queued (
    room TEXT NOT NULL, request TEXT NOT NULL, PRIMARY KEY(room,request)
  );`);
  const select = db.prepare('SELECT metadata FROM shared_direct_hosts WHERE room=?');
  const save = db.prepare('INSERT INTO shared_direct_hosts VALUES(?,?) ON CONFLICT(room) DO UPDATE SET metadata=excluded.metadata');
  const localOwner = db.prepare("SELECT * FROM shared_room_links WHERE server_room=? AND role='owner' AND device_key<>''");
  const revokes = db.prepare('SELECT participant FROM shared_direct_revokes WHERE room=?');
  const forgetRevoke = db.prepare('DELETE FROM shared_direct_revokes WHERE room=? AND participant=?');
  const queueReceipt = db.prepare('SELECT 1 FROM shared_direct_queued WHERE room=? AND request=?');
  const saveReceipt = db.prepare('INSERT OR IGNORE INTO shared_direct_queued VALUES(?,?)');
  const cleanReceipts = db.prepare('DELETE FROM shared_direct_queued WHERE room=? AND request NOT IN (SELECT request_id FROM shared_room_outbox WHERE room=?)');
  const refreshAt = new Map();
  const refreshJobs = new Map();
  const chosen = new Map();
  const tunnelStop = new AbortController();
  let tunnel, startingTunnel, tunnelRetryAt=0, tunnelFailures=0;
  // A refused quick tunnel (429 on shared school/dorm IPs) is retried after 1, 2, 4 … up to 15 minutes.
  const tunnelBackoff=()=>Math.min(15*60000,60000*2**Math.min(4,tunnelFailures++));
  const metadata = room => {
    const record = select.get(room);
    return record ? JSON.parse(record.metadata) : null;
  };
  const meshFlag = db.prepare('SELECT 1 AS yes FROM shared_mesh_rooms WHERE room=?');
  const saveMeshFlag = db.prepare('INSERT OR IGNORE INTO shared_mesh_rooms VALUES(?)');
  const anyLink = db.prepare("SELECT * FROM shared_room_links WHERE server_room=? AND device_key<>''");
  const meshes = new Map();
  const legacyUntil = new Map();
  const journal = meshOn ? createReplicationJournal(db,{
    stageData:(room,_entry,data)=>{ if (data!==undefined) direct.storeFiles(room,data); },
    applyControl:(room,event)=>{ if (event.kind==='revoke') direct.revoke(room,event.participantId); }
  }) : null;
  const hasHead = meshOn ? db.prepare('SELECT 1 AS yes FROM shared_replication_heads WHERE room=?') : null;
  const dropHead = meshOn ? db.prepare('DELETE FROM shared_replication_heads WHERE room=?') : null;
  const isMesh = room => meshOn && Boolean(meshFlag.get(room));
  const cutover=createCutoverStore(db);
  const direct = createDirect({db,local,onCommit:link=>notify(link.room),ownerLink(room) {
    if (!cutover.legacyWritable(room)) return null;
    const link = localOwner.get(room);
    return link && metadata(room)?.deviceId === link.device ? link : null;
  },mesh:meshOn?{
    link:room=>isMesh(room)?anyLink.get(room)??null:null,
    commit:(link,who,prepared)=>hubCommit(link,who,prepared),
    replicate:(link,who,body)=>{
      if (body?.protocol!=='pc-voting') return acknowledgeProposal(link,who,body);
      if (!pcVoting) throw httpError(404,'PC voting is not active.');
      if (body.kind==='stage') return pcVoting.receiveReplica(link,who,body);
      if (body.kind==='commit') return pcVoting.receiveCommit(link,who,body);
      throw httpError(400,'Invalid PC replication operation.');
    },
    entries:(link,after)=>listEntries(link,after),
    ...(pcVoting?{vote:(link,who,request)=>pcVoting.receiveVote(link,who,request)}:{})
  }:undefined});

  let listenerPort=0;
  function tunnelCandidate(port,room) {
    listenerPort=port;
    if (tunnel) return {kind:'tunnel',origin:tunnel.origin};
    // The hub's remote tunnel already reaches this PC; reuse it instead of asking trycloudflare for a
    // second one, which crowded networks (school, dorm) often refuse with 429.
    const borrowed=borrowedTunnel();
    if (typeof borrowed==='string'&&/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(borrowed)) return {kind:'tunnel',origin:borrowed};
    if (startingTunnel || Date.now()<tunnelRetryAt || tunnelStop.signal.aborted) return null;
    const executable=tunnelExecutable();
    if (!executable&&!prepareTunnel) { tunnelRetryAt=Date.now()+60000; return null; }
    const update=()=>{
      refreshAt.clear();
      notify(room);
    };
    startingTunnel=(async()=>{
      const available=executable||await ensureSharedCloudflared(local);
      if(!available||tunnelStop.signal.aborted)return null;
      return startSharedTunnel({port,executable:available,signal:tunnelStop.signal});
    })().then(result=>{
      if (!result) return;
      tunnel=result;
      tunnelFailures=0;
      update();
      void result.closed.then(()=>{
        if (tunnel===result) tunnel=null;
        tunnelRetryAt=Date.now()+60000;
        update();
      });
    }).catch(()=>{}).finally(()=>{
      if (!tunnel) tunnelRetryAt=Date.now()+tunnelBackoff();
      startingTunnel=null;
    });
    return null;
  }

  async function importLegacy(link, client) {
    const {server_room:room,device_key:key} = link;
    let page;
    do {
      await sync.syncOnce(db,room,async (id,after) => {
        page = await client.events(id,key,after);
        return page;
      });
    } while (page.hasMore);
  }

  async function refreshOwner(link, client) {
    const {server_room:room,device_key:key} = link;
    const who = await client.host(room,key);
    if (who.host && who.host.deviceId !== link.device) throw Error('Shared room host changed');
    const listener = await direct.ensureListener();
    const tunnelAddr=tunnelCandidate(listener.port,link.room);
    const candidates=tunnelAddr?[...listener.candidates,tunnelAddr]:listener.candidates;
    if (who.host && who.host.fingerprint !== listener.fingerprint) throw Error('Shared room host identity changed');
    const pendingRevokes = revokes.all(room);
    for (const {participant} of pendingRevokes) {
      await client.revoke(room,key,participant);
      forgetRevoke.run(room,participant);
    }
    for (const device of direct.pendingLeaves(room)) {
      await client.leave(room,key,device);
      direct.acknowledgeLeave(room,device);
    }
    const {devices} = await client.roster(room,key);
    direct.setRoster(room,devices);
    if (!who.host) await importLegacy(link,client);
    else if (sync.cursor(db,room) < who.host.legacyEnd) await importLegacy(link,client);
    if (!who.host && !candidates.length) return null;
    const host = candidates.length ? (await client.publishHost(room,key,{
      fingerprint:listener.fingerprint,candidates,legacyEnd:who.host?.legacyEnd ?? sync.cursor(db,room)
    })).host : who.host;
    if (!host || host.deviceId !== link.device) throw Error('Invalid shared room host');
    save.run(room,JSON.stringify(host));
    const {items} = await client.pending(room,key);
    for (const item of items) {
      if (!cutover.legacyWritable(room)) break;
      const live = devices.find(device=>device.deviceId===item.deviceId);
      // A device can join between this roster read and the queue read.
      // Leave its receipt in place until the next roster includes it.
      if (!item.revoked && !live) continue;
      if (!item.revoked && live && !live.revoked) {
        try { direct.commit(link,live,{kind:'message',requestId:item.requestId,text:item.text}); }
        catch (error) { if (error.status!==409 && error.status!==403) throw error; }
      }
      await client.acknowledge(room,key,item.queueId);
    }
    return host;
  }

  function maintainOwner(link,client) {
    const room = link.server_room;
    if (refreshJobs.has(room)) return refreshJobs.get(room);
    if (Date.now() < (refreshAt.get(room)||0)) return Promise.resolve(metadata(room));
    const job = refreshOwner(link,client).then(host=>{
      refreshAt.set(room,Date.now()+refreshMs);
      return host;
    }).catch(error=>{
      refreshAt.set(room,Date.now()+(error.status===404?refreshMs:2000));
      if (error.status===404 && !metadata(room)) return null;
      throw error;
    }).finally(()=>{
      refreshJobs.delete(room);
      notify(link.room);
    });
    refreshJobs.set(room,job);
    return job;
  }

  function requestPcVote(link,peer,request) {
    if (!pcVoting || peer.deviceId===link.device || request.candidateId!==link.device)
      throw Error('Invalid shared room vote transport context');
    return callHost(link,peer,'POST','vote',request,{timeout:3500,cacheKey:link.server_room+':vote:'+peer.deviceId});
  }

  function requestPcReplication(link,peer,kind,body) {
    if (!pcVoting || peer.deviceId===link.device || !['stage','commit'].includes(kind))
      throw Error('Invalid shared room replication transport context');
    return callHost(link,peer,'POST','replicate',{...body,protocol:'pc-voting',kind},
      {timeout:8000,cacheKey:link.server_room+':pc-replica:'+peer.deviceId});
  }

  function callPeer(link,host,method,after,body,resource='events') {
    return callHost(link,host,method,resource+(resource==='events'&&method==='GET'?'?after='+after:''),body);
  }

  async function callHost(link,host,method,resource,body,{timeout,cacheKey}={}) {
    const room = link.server_room;
    const route = '/shared-direct/v1/rooms/'+encodeURIComponent(room)+'/'+resource;
    const downloading=resource.startsWith('files/');
    const candidates = [...host.candidates].sort((a,b)=>priority.indexOf(a.kind)-priority.indexOf(b.kind));
    const cache = cacheKey ?? room;
    const active = chosen.get(cache);
    // Reuse a working address while continuing to prefer LAN on the next directory refresh.
    if (active && candidates.some(candidate=>candidate.origin===active.origin)) {
      candidates.sort((a,b)=>Number(b.origin===active.origin)-Number(a.origin===active.origin));
    }
    let authError;
    for (const candidate of candidates) {
      try {
        const viaTunnel=candidate.kind==='tunnel';
        const response = await pinnedJson(candidate.origin,host.fingerprint,route,
          {method,key:link.device_key,body,
            timeout:timeout??((downloading||body?.files?.length)?20000:viaTunnel?5000:1200),
            maxBytes:downloading||resource.startsWith('entries')?24*1024*1024:8*1024*1024,
            ...(viaTunnel?{connectSocket:signal=>connectSharedTunnel(candidate.origin,{signal})}:{})});
        chosen.set(cache,candidate);
        return response;
      } catch (error) {
        if (terminal(error)) authError=error;
      }
    }
    chosen.delete(cache);
    if (authError) throw authError;
    throw Error('Shared room host unreachable');
  }

  async function lookupMember(link,client,force=false) {
    const {server_room:room,device_key:key} = link;
    const cached = metadata(room);
    if (!force && Date.now()<(refreshAt.get(room)||0)) return cached;
    try {
      const {host} = await client.host(room,key);
      refreshAt.set(room,Date.now()+refreshMs);
      if (!host) return cached;
      if (cached && (host.deviceId!==cached.deviceId || host.fingerprint!==cached.fingerprint))
        throw Object.assign(Error('Shared room host identity changed'),{status:409});
      save.run(room,JSON.stringify(host));
      chosen.delete(room);
      return host;
    } catch (error) {
      refreshAt.set(room,Date.now()+2000);
      if (terminal(error)) throw error;
      if (cached || error.status===404) return cached;
      throw error;
    }
  }

  async function pullPeer(link,host) {
    let page;
    do {
      await sync.syncOnce(db,link.server_room,async (_room,after) => {
        page = await callPeer(link,host,'GET',after);
        for (const event of page.events) {
          for (const file of event.attachments||[]) {
            const stored=attachmentPath(event,file);
            if (!fs.existsSync(stored)) {
              const {data}=await callPeer(link,host,'GET',0,undefined,'files/'+file.id);
              cacheFile(event,file,data);
            }
          }
        }
        return page;
      });
    } while (page.hasMore);
  }

  function attachmentPath(event,file) {
    if (!/^[a-f0-9-]{36}$/.test(event.eventId) || !/^[a-f0-9]{64}$/.test(file.id) ||
        typeof file.name!=='string' || !/^[\w.\-\u3131-\uD7A3 ]{1,80}$/.test(file.name))
      throw Error('Invalid shared attachment reference');
    return path.join(uploads,event.eventId+'-'+file.id.slice(0,16)+'-'+file.name);
  }

  function cacheFile(event,file,data) {
    const content=Buffer.from(typeof data==='string'?data:'','base64');
    if (!content.length || content.length!==file.size || content.length>fileLimit || digest(content)!==file.id)
      throw Error('Invalid shared attachment payload');
    fs.mkdirSync(uploads,{recursive:true});
    const target=attachmentPath(event,file);
    const temp=target+'.tmp';
    fs.writeFileSync(temp,content,{mode:0o600});
    fs.renameSync(temp,target);
  }

  function attachmentText(link,event) {
    if (!event.attachments?.length) return event.text;
    const files=event.attachments.map(file=>{
      const stored=attachmentPath(event,file);
      if (!fs.existsSync(stored) && (link.role==='owner' || isMesh(link.server_room))) {
        try { cacheFile(event,file,direct.readFile(link,file.id).data); } catch {}
      }
      if (!fs.existsSync(stored)) throw Error('Shared attachment is missing');
      return '- '+file.name+': '+stored;
    });
    return (event.text||'첨부 파일을 보냈습니다.')+'\n\n[첨부 파일]\n'+files.join('\n');
  }

  // ---- mesh mode: every PC runs the same loop; the Site lease decides which one is the hub --------------------
  function exclusive(mesh,action) {
    const next = mesh.locked.then(action);
    mesh.locked = next.catch(()=>{});
    return next;
  }

  function ensureMesh(link,client) {
    let mesh = meshes.get(link.server_room);
    if (!mesh || mesh.key!==link.device_key || mesh.device!==link.device) {
      mesh = {key:link.device_key,device:link.device,link,client,state:null,locked:Promise.resolve()};
      const current = mesh;
      const facade = new Proxy({},{get:(_,name)=>(...args)=>current.client[name](...args)});
      mesh.cons = createSharedConsensus({journal,client:facade,room:link.server_room,key:link.device_key,
        deviceId:link.device,readPeerEntries:(state,after)=>readPeerEntries(current,state,after)});
      meshes.set(link.server_room,mesh);
    }
    mesh.link = link;
    mesh.client = client;
    return mesh;
  }

  const hubOf = mesh => mesh.state?.mode==='mesh' && mesh.state.leader?.deviceId===mesh.device;

  async function readPeerEntries(mesh,state,after) {
    const leader = state.leader?.deviceId;
    const peers = state.peers.filter(peer=>peer.deviceId!==mesh.device)
      .sort((a,b)=>Number(b.deviceId===leader)-Number(a.deviceId===leader));
    const found = [];
    for (const peer of peers) {
      let cursor = after;
      try {
        for (let pages=0;pages<40;pages++) {
          const reply = await callHost(mesh.link,peer,'GET','entries?after='+cursor,undefined,
            {timeout:15000,cacheKey:mesh.link.server_room+':'+peer.deviceId});
          found.push(...reply.entries);
          const last = reply.entries.at(-1)?.entry.seq;
          if (!reply.hasMore || last===undefined || last<=cursor) break;
          cursor = last;
        }
      } catch {}
      if (found.some(item=>item.entry.seq>=state.seq)) break;
    }
    return found;
  }

  function listEntries(link,after) {
    if (!Number.isSafeInteger(after) || after<0) throw httpError(400,'Invalid replication cursor.');
    const room = link.server_room;
    const limit = 50;
    const withData = entry=>({entry,...(entry.dataDigest?{data:direct.loadFiles(room,entry.event.attachments)}:{})});
    const entries = journal.read(room,after,limit).map(withData);
    const staged = journal.pending(room);
    const last = entries.at(-1)?.entry.seq ?? after;
    if (entries.length<limit && staged && staged.seq>after && last===journal.getHead(room).seq) entries.push(withData(staged));
    return {entries,hasMore:entries.length>=limit};
  }

  async function acknowledgeProposal(link,who,body) {
    const mesh = meshes.get(link.server_room);
    if (!mesh) throw httpError(503,'The shared room is still starting.');
    if (!body?.entry || typeof body.entry!=='object') throw httpError(400,'A replication entry is required.');
    try {
      await mesh.cons.acknowledgeFromLeader({entry:body.entry,data:body.data},who.deviceId);
    } catch (error) {
      throw error.status ? error : httpError(409,error.message,'replica_rejected');
    }
    return {ok:true};
  }

  async function replicate(mesh) {
    const room = mesh.link.server_room;
    const entry = journal.pending(room);
    if (!entry) return;
    const data = entry.dataDigest ? direct.loadFiles(room,entry.event.attachments) : undefined;
    const state = await mesh.client.checkpoint(room,mesh.key);
    const pushes = Promise.allSettled(state.peers.filter(peer=>peer.deviceId!==mesh.device).map(peer=>
      callHost(mesh.link,peer,'POST','replicate',{entry,...(data?{data}:{})},
        {timeout:8000,cacheKey:room+':'+peer.deviceId})));
    // A peer this PC cannot reach pulls the entry itself; do not spend the whole commit window waiting for it.
    await Promise.race([pushes,delay(1000)]);
  }

  // Short probe first, so the address that actually connects is cached before a long request uses it.
  async function ensureRoute(link,peer,cacheKey) {
    const cached = chosen.get(cacheKey);
    if (cached && peer.candidates.some(candidate=>candidate.origin===cached.origin)) return;
    await callHost(link,peer,'GET','entries?after='+Number.MAX_SAFE_INTEGER,undefined,{cacheKey});
  }

  // The hub may have no way to connect to this PC (another network, firewall). This PC reaches the hub,
  // so it fetches the entry waiting for confirmation, stores it and acknowledges it on the Site.
  async function pullProposal(mesh) {
    const state = mesh.state, leader = state?.leader;
    if (state?.mode!=='mesh' || !leader || leader.deviceId===mesh.device) return;
    const room = mesh.link.server_room;
    const cacheKey = room+':'+leader.deviceId;
    await ensureRoute(mesh.link,leader,cacheKey);
    const head = journal.getHead(room);
    const reply = await callHost(mesh.link,leader,'GET','entries?after='+head.seq,undefined,{timeout:15000,cacheKey});
    const item = reply.entries.find(found=>found.entry.seq===head.seq+1);
    if (!item || item.entry.hash===mesh.acknowledged) return;
    await mesh.cons.acknowledgeFromLeader(item,leader.deviceId);
    mesh.acknowledged = item.entry.hash;
  }

  // A majority of live PCs must store the entry before the Site accepts the checkpoint.
  async function settle(mesh,event,data) {
    const end = Date.now()+meshCommitMs;
    for (;;) {
      try { return await mesh.cons.propose(event,data); }
      catch (error) {
        if (error.code!=='checkpoint_conflict' || Date.now()>=end) throw error;
        await replicate(mesh).catch(()=>{});
        await delay(150);
      }
    }
  }

  function hubCommit(link,who,prepared) {
    const room = link.server_room;
    const mesh = meshes.get(room);
    if (!mesh) throw httpError(503,'The shared room is still starting.');
    return exclusive(mesh,async()=>{
      const device = who ?? {deviceId:link.device,authorId:link.participant,displayName:link.display_name};
      // Finish an entry this hub staged earlier but could not confirm yet; a new one cannot share its slot.
      const stuck = journal.pending(room);
      if (stuck && stuck.event.kind==='message' && stuck.epoch===mesh.state?.epoch) {
        const data = stuck.dataDigest ? direct.loadFiles(room,stuck.event.attachments) : undefined;
        const done = await settle(mesh,stuck.event,data);
        if (done.deviceId===device.deviceId && done.requestId===prepared.requestId) return {event:done};
      }
      const earlier = journal.findRequest(room,device.deviceId,prepared.requestId);
      if (earlier) {
        if (earlier.text!==prepared.text || JSON.stringify(earlier.attachments??[])!==JSON.stringify(prepared.attachments))
          throw httpError(409,'Request ID already used for another message.','request_conflict');
        return {event:earlier};
      }
      const event = {eventId:randomUUID(),kind:'message',requestId:prepared.requestId,authorId:device.authorId,
        deviceId:device.deviceId,agentId:null,displayName:device.displayName,text:prepared.text,
        createdAt:new Date().toISOString(),...(prepared.attachments.length?{attachments:prepared.attachments}:{})};
      const data = prepared.files.length
        ? prepared.files.map(({reference,bytes})=>({id:reference.id,name:reference.name,data:bytes.toString('base64')}))
        : undefined;
      return {event:await settle(mesh,event,data)};
    });
  }

  async function sendMessage(mesh,link,message) {
    if (hubOf(mesh)) return hubCommit(link,null,direct.prepareMessage(message));
    const leader = mesh.state?.leader;
    if (!leader) throw Error('No shared room hub is available');
    const cacheKey = link.server_room+':'+leader.deviceId;
    await ensureRoute(link,leader,cacheKey);
    return callHost(link,leader,'POST','events',message,{timeout:meshCommitMs+8000,cacheKey});
  }

  async function drainQueue(mesh,link,client,state,devices) {
    const {server_room:room,device_key:key} = link;
    const {items} = await client.pending(room,key,state.epoch);
    for (const item of items) {
      const live = devices.find(device=>device.deviceId===item.deviceId);
      if (!item.revoked && !live) continue;
      if (!item.revoked && live && !live.revoked) {
        try {
          const prepared = direct.prepareMessage({kind:'message',requestId:item.requestId,text:item.text});
          await hubCommit(link,{deviceId:live.deviceId,authorId:live.participantId,displayName:live.displayName},prepared);
        } catch (error) {
          if (error.code!=='request_conflict' && error.status!==400) return;
        }
      }
      await client.acknowledge(room,key,item.queueId,state.epoch);
    }
  }

  async function tryActivate(link,client) {
    const {server_room:room,device_key:key} = link;
    let host;
    try { ({host} = await client.host(room,key)); }
    catch (error) { if (error.status===404) return false; throw error; }
    if (host) return false;
    await importLegacy(link,client);
    const mesh = ensureMesh(link,client);
    const listener = await direct.ensureListener();
    if (!listener.candidates.length) return false;
    try {
      const state = await mesh.cons.elect({fingerprint:listener.fingerprint,candidates:listener.candidates},{activate:true});
      if (state.mode!=='mesh') return false;
      mesh.state = state;
      saveMeshFlag.run(room);
      return true;
    } catch (error) {
      // The head is derived data. Forget it so a later legacy sync cannot trip the journal's cursor check.
      dropHead.run(room);
      if ([400,404,409].includes(error.status)) return false;
      throw error;
    }
  }

  // undefined means this room still uses the owner-host (legacy) path.
  async function runMesh(link,client) {
    const {server_room:room,device_key:key} = link;
    if (!isMesh(room)) {
      if (Date.now()<(legacyUntil.get(room)||0)) return undefined;
      let state;
      try { state = await client.checkpoint(room,key); }
      catch (error) {
        if (error.status===401 || error.status===403) throw error;
        legacyUntil.set(room,Date.now()+refreshMs);
        return undefined;
      }
      if (state.mode==='mesh') saveMeshFlag.run(room);
      else if (link.role!=='owner' || !await tryActivate(link,client)) {
        legacyUntil.set(room,Date.now()+(link.role==='owner'?5000:refreshMs));
        return undefined;
      }
    }
    const mesh = ensureMesh(link,client);
    if (!hasHead.get(room)) await importLegacy(link,client);
    const listener = await direct.ensureListener();
    const needsTunnel = hubOf(mesh) || !listener.candidates.length;
    const tunnel = needsTunnel ? tunnelCandidate(listener.port,link.room) : null;
    const candidates = tunnel ? [...listener.candidates,tunnel] : listener.candidates;
    if (!candidates.length) throw Error('다른 PC가 닿을 주소가 아직 없어요. 임시 터널을 준비하고 있어요.');
    const state = await mesh.cons.elect({fingerprint:listener.fingerprint,candidates});
    mesh.state = state;
    const {devices} = await client.roster(room,key);
    direct.setRoster(room,devices);
    const hub = hubOf(mesh);
    if (hub) {
      await drainQueue(mesh,link,client,state,devices);
      if (state.backupCount) await mesh.cons.pruneBackup().catch(()=>{});
    }
    let sent = 0;
    if (!hub) await pullProposal(mesh).catch(()=>{});
    if (link.hydrated) {
      // With two PCs this one may be the only other voter, so it must confirm its own message while waiting.
      let waiting = !hub && Boolean(db.prepare('SELECT 1 FROM shared_room_outbox WHERE room=?').get(room));
      const pump = (async()=>{
        while (waiting) {
          await delay(400);
          if (waiting) await pullProposal(mesh).catch(()=>{});
        }
      })();
      try {
        sent = await sync.flushOutbox(db,room,key,{send:(_room,_key,message)=>sendMessage(mesh,link,message)});
      } catch (error) {
        if (error.status===401 || error.status===403) throw error;
        // Hub unreachable: hand plain text to the Site queue. Files stay in the local outbox until a hub is reachable.
        if (!hub) await queueAtSite(link,client);
      } finally {
        waiting = false;
        await pump;
      }
    }
    if (sent) await mesh.cons.refresh().catch(()=>{});
    return {path:hub?'hub':chosen.get(room+':'+mesh.state.leader?.deviceId)?.kind??'lan',sent,mesh:true};
  }

  async function queueAtSite(link,client) {
    const {server_room:room,device_key:key} = link;
    const pending = db.prepare('SELECT payload FROM shared_room_outbox WHERE room=? ORDER BY rowid').all(room);
    for (const row of pending) {
      const message = JSON.parse(row.payload);
      if (message.files?.length || queueReceipt.get(room,message.requestId)) continue;
      const receipt = await client.queue(room,key,message);
      if (receipt?.requestId!==message.requestId || typeof receipt.queueId!=='string') throw Error('Invalid shared queue acknowledgement');
      saveReceipt.run(room,message.requestId);
    }
  }

  async function run(link,client) {
    if (meshOn) {
      const result = await runMesh(link,client);
      if (result!==undefined) return result;
    }
    return runLegacy(link,client);
  }

  async function runLegacy(link,client) {
    const {server_room:room,device_key:key} = link;
    if (!cutover.legacyWritable(room)) throw httpError(409,'Waiting for the shared room voting cutover.','cutover_pending');
    if (link.role==='owner') {
      const host = metadata(room) || await maintainOwner(link,client);
      if (!host) return null;
      await direct.ensureListener();
      const sent = link.hydrated && await sync.flushOutbox(db,room,key,{send:(_room,_key,message)=>{
        if (!cutover.legacyWritable(room)) throw httpError(409,'Waiting for the shared room voting cutover.','cutover_pending');
        return direct.commit(link,null,message);
      }});
      void maintainOwner(link,client).catch(()=>{});
      return {path:'host',sent};
    }
    let host = metadata(room);
    if (!host) host = await lookupMember(link,client);
    if (!host) return null;
    try {
      try { await pullPeer(link,host); }
      catch (error) {
        if (terminal(error)) throw error;
        host = await lookupMember(link,client,true);
        await pullPeer(link,host);
      }
      const sent = link.hydrated && await sync.flushOutbox(db,room,key,{send:(_room,_key,message)=>callPeer(link,host,'POST',0,message)});
      if (sent) cleanReceipts.run(room,room);
      if (sent) await pullPeer(link,host);
      return {path:chosen.get(room)?.kind,sent};
    } catch (error) {
      if (terminal(error)) throw error;
      // Site acceptance is durable. Until the owner commits, keep the local outbox too.
      const pending = db.prepare('SELECT payload FROM shared_room_outbox WHERE room=? ORDER BY rowid').all(room);
      for (const row of pending) {
        const message=JSON.parse(row.payload);
        if (message.files?.length||queueReceipt.get(room,message.requestId)) continue;
        const receipt=await client.queue(room,key,message);
        if (receipt?.requestId!==message.requestId || typeof receipt.queueId!=='string') throw Error('Invalid shared queue acknowledgement');
        saveReceipt.run(room,message.requestId);
      }
      return {path:'queued'};
    }
  }

  async function revoke(link,client,participant) {
    const room=link.server_room;
    if (isMesh(room)) {
      // The hub that is current when the Site roster changes picks up the revocation on its next refresh.
      direct.revoke(room,participant);
      return client.revoke(room,link.device_key,participant);
    }
    if (link.role!=='owner' || !metadata(room)) return client.revoke(room,link.device_key,participant);
    direct.revoke(room,participant);
    db.prepare('INSERT OR IGNORE INTO shared_direct_revokes VALUES(?,?)').run(room,participant);
    refreshAt.delete(room);
    await maintainOwner(link,client).catch(()=>{});
  }

  async function leave(link,client) {
    const host=isMesh(link.server_room)?null:metadata(link.server_room);
    if (host) {
      try {
        const response=await callPeer(link,host,'POST',0,undefined,'leave');
        if (response?.ok===true) return response;
      } catch {}
    }
    return client.leave(link.server_room,link.device_key,link.device);
  }

  const close=()=>{
    tunnelStop.abort();
    return direct.close();
  };
  // For the hub's HTTP server: a /shared-tls/v1 upgrade that arrived through its remote tunnel.
  const handleTunnelUpgrade=(request,socket,head)=>listenerPort>0&&acceptTunnelUpgrade(request,socket,head,listenerPort);
  return {run,revoke,leave,attachmentText,handleTunnelUpgrade,_tunnelCandidateForTest:tunnelCandidate,requestPcVote,requestPcReplication,
    active:room=>isMesh(room)||Boolean(metadata(room)),close};
}

module.exports = {createRoutes,packFiles};

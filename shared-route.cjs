'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const sync = require('./shared-sync.cjs');
const {createDirect} = require('./shared-direct.cjs');
const {pinnedJson} = require('./shared-tls.cjs');
const {startSharedTunnel,connectSharedTunnel} = require('./shared-tunnel.cjs');

const refreshMs = 15000;
const terminal = error => [401, 403, 409].includes(error.status);
const priority = ['lan', 'tailscale', 'tunnel'];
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

function createRoutes({db, local, uploads=path.join(local,'uploads'), tunnelExecutable=()=>null, notify = () => {}}) {
  db.exec(`CREATE TABLE IF NOT EXISTS shared_direct_hosts (
    room TEXT PRIMARY KEY, metadata TEXT NOT NULL
  );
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
  let tunnel, startingTunnel, tunnelRetryAt=0;
  const metadata = room => {
    const record = select.get(room);
    return record ? JSON.parse(record.metadata) : null;
  };
  const direct = createDirect({db,local,onCommit:link=>notify(link.room),ownerLink(room) {
    const link = localOwner.get(room);
    return link && metadata(room)?.deviceId === link.device ? link : null;
  }});

  function tunnelCandidate(port,room) {
    if (tunnel) return {kind:'tunnel',origin:tunnel.origin};
    if (startingTunnel || Date.now()<tunnelRetryAt || tunnelStop.signal.aborted) return null;
    const executable=tunnelExecutable();
    if (!executable) { tunnelRetryAt=Date.now()+60000; return null; }
    const update=()=>{
      refreshAt.clear();
      notify(room);
    };
    startingTunnel=startSharedTunnel({port,executable,signal:tunnelStop.signal}).then(result=>{
      if (!result) return;
      tunnel=result;
      update();
      void result.closed.then(()=>{
        if (tunnel===result) tunnel=null;
        tunnelRetryAt=Date.now()+60000;
        update();
      });
    }).catch(()=>{}).finally(()=>{
      if (!tunnel) tunnelRetryAt=Date.now()+60000;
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

  async function callPeer(link,host,method,after,body,resource='events') {
    const room = link.server_room;
    const prefix='/shared-direct/v1/rooms/'+encodeURIComponent(room);
    const downloading=resource.startsWith('files/');
    const route = prefix+'/'+resource+(resource==='events'&&method==='GET'?'?after='+after:'');
    const candidates = [...host.candidates].sort((a,b)=>priority.indexOf(a.kind)-priority.indexOf(b.kind));
    const active = chosen.get(room);
    // Reuse a working address while continuing to prefer LAN on the next directory refresh.
    if (active && candidates.some(candidate=>candidate.origin===active.origin)) {
      candidates.sort((a,b)=>Number(b.origin===active.origin)-Number(a.origin===active.origin));
    }
    let authError;
    for (const candidate of candidates) {
      try {
        const viaTunnel=candidate.kind==='tunnel';
        const response = await pinnedJson(candidate.origin,host.fingerprint,route,
          {method,key:link.device_key,body,timeout:(downloading||body?.files?.length)?20000:viaTunnel?5000:1200,
            maxBytes:downloading?12*1024*1024:8*1024*1024,
            ...(viaTunnel?{connectSocket:signal=>connectSharedTunnel(candidate.origin,{signal})}:{})});
        chosen.set(room,candidate);
        return response;
      } catch (error) {
        if (terminal(error)) authError=error;
      }
    }
    chosen.delete(room);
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
      if (!fs.existsSync(stored) && link.role==='owner') cacheFile(event,file,direct.readFile(link,file.id).data);
      if (!fs.existsSync(stored)) throw Error('Shared attachment is missing');
      return '- '+file.name+': '+stored;
    });
    return (event.text||'첨부 파일을 보냈습니다.')+'\n\n[첨부 파일]\n'+files.join('\n');
  }

  async function run(link,client) {
    const {server_room:room,device_key:key} = link;
    if (link.role==='owner') {
      const host = metadata(room) || await maintainOwner(link,client);
      if (!host) return null;
      await direct.ensureListener();
      const sent = link.hydrated && await sync.flushOutbox(db,room,key,{send:(_room,_key,message)=>direct.commit(link,null,message)});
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
    if (link.role!=='owner' || !metadata(room)) return client.revoke(room,link.device_key,participant);
    direct.revoke(room,participant);
    db.prepare('INSERT OR IGNORE INTO shared_direct_revokes VALUES(?,?)').run(room,participant);
    refreshAt.delete(room);
    await maintainOwner(link,client).catch(()=>{});
  }

  async function leave(link,client) {
    const host=metadata(link.server_room);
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
  return {run,revoke,leave,attachmentText,active:room=>Boolean(metadata(room)),close};
}

module.exports = {createRoutes,packFiles};

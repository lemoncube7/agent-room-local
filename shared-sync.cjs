'use strict';

// Transport adapters normalize the server protocol to {id, seq, ...} before calling this module.
function cursor(db, room) {
  return db.prepare('SELECT cursor FROM shared_room_cursors WHERE room=?').get(room)?.cursor || 0;
}

function applyPage(db, room, events, nextAfter) {
  if (typeof room !== 'string' || !room || !Array.isArray(events)) throw Error('Invalid shared room page');
  db.exec('BEGIN IMMEDIATE');
  try {
    let last = cursor(db, room);
    const findSeq = db.prepare('SELECT event_id,payload FROM shared_room_events WHERE room=? AND seq=?');
    const findId = db.prepare('SELECT seq,payload FROM shared_room_events WHERE room=? AND event_id=?');
    const insert = db.prepare('INSERT INTO shared_room_events(room,seq,event_id,payload) VALUES(?,?,?,?)');
    for (const event of events) {
      const eventId=event?.eventId || event?.id;
      if (!event || typeof eventId !== 'string' || !eventId || !Number.isSafeInteger(event.seq) || event.seq < 1 || (event.roomId && event.roomId !== room)) throw Error('Invalid shared event');
      const payload = JSON.stringify(event);
      const bySeq = findSeq.get(room, event.seq), byId = findId.get(room, eventId);
      if (bySeq || byId) {
        if (!bySeq || !byId || bySeq.event_id !== eventId || byId.seq !== event.seq || bySeq.payload !== payload) throw Error('Conflicting shared event');
        continue;
      }
      if (event.seq <= last) throw Error('Out-of-order shared event');
      insert.run(room, event.seq, eventId, payload);
      last = event.seq;
    }
    if (nextAfter !== undefined && (!Number.isSafeInteger(nextAfter) || nextAfter !== last)) throw Error('Invalid shared page cursor');
    db.prepare('INSERT INTO shared_room_cursors(room,cursor) VALUES(?,?) ON CONFLICT(room) DO UPDATE SET cursor=excluded.cursor').run(room,last);
    db.exec('COMMIT');
    return last;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

// A caller may retry after a transport failure: the committed cursor is the only resume point.
async function syncOnce(db, room, fetchPage) {
  const page = await fetchPage(room, cursor(db, room));
  return Array.isArray(page) ? applyPage(db, room, page) : applyPage(db, room, page.events, page.nextAfter);
}

function createClient(origin, fetchImpl=fetch) {
  const url=new URL(origin);
  if(url.protocol!=='https:' || url.username || url.password || url.pathname!=='/' || url.search || url.hash) throw Error('Shared Worker must be an HTTPS origin');
  const base=url.origin+'/api/shared/v1';
  const path=room=>'/rooms/'+encodeURIComponent(room);
  async function request(route, {method='GET',key,body}={}) {
    const response=await fetchImpl(base+route,{method,redirect:'error',signal:AbortSignal.timeout(10000),headers:{...(key?{Authorization:'Bearer '+key}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
    const data=await response.json();
    if(!response.ok) {
      const error=Error(data?.error?.message || 'Shared room request failed');
      error.status=response.status;
      error.code=data?.error?.code;
      throw error;
    }
    return data;
  }
  return {
    create:(key,info)=>request('/rooms',{method:'POST',key,body:info}),
    invite:(room,key,expiresInSeconds)=>request(path(room)+'/invites',{method:'POST',key,body:{expiresInSeconds}}),
    join:(room,info)=>request(path(room)+'/join',{method:'POST',body:info}),
    events:(room,key,after)=>request(path(room)+'/events?after='+encodeURIComponent(after)+'&limit=100',{key}),
    send:(room,key,message)=>request(path(room)+'/events',{method:'POST',key,body:message}),
    host:(room,key)=>request(path(room)+'/host',{key}),
    publishHost:(room,key,host)=>request(path(room)+'/host',{method:'PUT',key,body:host}),
    roster:(room,key)=>request(path(room)+'/roster',{key}),
    pending:(room,key,epoch)=>request(path(room)+'/queue'+(epoch===undefined?'':'?epoch='+encodeURIComponent(epoch)),{key}),
    queue:(room,key,message)=>request(path(room)+'/queue',{method:'POST',key,body:message}),
    acknowledge:(room,key,queueId,epoch)=>request(path(room)+'/queue/'+encodeURIComponent(queueId)+(epoch===undefined?'':'?epoch='+encodeURIComponent(epoch)),{method:'DELETE',key}),
    elect:(room,key,device)=>request(path(room)+'/election',{method:'POST',key,body:device}),
    checkpoint:(room,key)=>request(path(room)+'/checkpoint',{key}),
    witnessVote:(room,key,vote)=>request(path(room)+'/witness-vote',{method:'POST',key,body:vote}),
    commitCheckpoint:(room,key,entry)=>request(path(room)+'/checkpoint',{method:'POST',key,body:entry}),
    acknowledgeReplica:(room,key,entry)=>request(path(room)+'/replica-ack',{method:'POST',key,body:entry}),
    backup:(room,key,after)=>request(path(room)+'/backup?after='+encodeURIComponent(after),{key}),
    pruneBackup:(room,key,{epoch,seq,hash})=>request(path(room)+'/backup/'+encodeURIComponent(seq)+'?epoch='+epoch+'&hash='+encodeURIComponent(hash),{method:'DELETE',key}),
    revoke:(room,key,participant)=>request(path(room)+'/participants/'+encodeURIComponent(participant),{method:'DELETE',key}),
    leave:(room,key,device)=>request(path(room)+'/devices/'+encodeURIComponent(device),{method:'DELETE',key})
  };
}
function enqueue(db,room,message) {
  if (!room || !message || typeof message.requestId !== 'string' || !message.requestId) throw Error('Missing shared request ID');
  const payload=JSON.stringify(message);
  const existing=db.prepare('SELECT payload FROM shared_room_outbox WHERE room=? AND request_id=?').get(room,message.requestId);
  if(existing && existing.payload!==payload) throw Error('Conflicting shared request');
  db.prepare('INSERT OR IGNORE INTO shared_room_outbox(room,request_id,payload) VALUES(?,?,?)').run(room,message.requestId,payload);
}
async function flushOutbox(db,room,key,client) {
  const rows=db.prepare('SELECT request_id,payload FROM shared_room_outbox WHERE room=? ORDER BY rowid').all(room);
  for(const row of rows) {
    const result=await client.send(room,key,JSON.parse(row.payload));
    if(!result?.event || result.event.requestId!==row.request_id || result.event.roomId!==room) throw Error('Invalid shared send acknowledgement');
    db.prepare('DELETE FROM shared_room_outbox WHERE room=? AND request_id=? AND payload=?').run(room,row.request_id,row.payload);
  }
  return rows.length;
}
async function flushOutboxIsolated(db,room,key,client) {
  db.exec('CREATE TABLE IF NOT EXISTS shared_room_outbox_failed(room TEXT NOT NULL, request_id TEXT NOT NULL, payload TEXT NOT NULL, status INTEGER, error TEXT NOT NULL, failed_at TEXT NOT NULL, PRIMARY KEY(room,request_id))');
  const rows=db.prepare('SELECT request_id,payload FROM shared_room_outbox WHERE room=? ORDER BY rowid').all(room);
  let sent=0, lastError=null;
  const skipped=[];
  for(const row of rows) {
    try{
      const result=await client.send(room,key,JSON.parse(row.payload));
      if(!result?.event || result.event.requestId!==row.request_id || result.event.roomId!==room) throw Error('Invalid shared send acknowledgement');
      db.prepare('DELETE FROM shared_room_outbox WHERE room=? AND request_id=? AND payload=?').run(room,row.request_id,row.payload);
      sent++;
    }catch(err){
      const perm4xx=err?.status>=400&&err.status<500&&err.status!==401&&err.status!==403&&err.status!==429;
      if(perm4xx){
        const reason=String(err.message||'HTTP '+err.status).slice(0,400);
        db.prepare('INSERT OR REPLACE INTO shared_room_outbox_failed(room,request_id,payload,status,error,failed_at) VALUES(?,?,?,?,?,?)').run(room,row.request_id,row.payload,err.status,reason,new Date().toISOString());
        db.prepare('DELETE FROM shared_room_outbox WHERE room=? AND request_id=? AND payload=?').run(room,row.request_id,row.payload);
        skipped.push({requestId:row.request_id,status:err.status,message:reason});
        continue;
      }
      lastError=err;
      break;
    }
  }
  return {sent,lastError,skipped};
}
module.exports = {cursor, applyPage, syncOnce, createClient, enqueue, flushOutbox, flushOutboxIsolated};

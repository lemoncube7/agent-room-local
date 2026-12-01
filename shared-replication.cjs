'use strict';

const {createHash} = require('node:crypto');
const genesisHash = '0'.repeat(64);
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isSequence = value => Number.isSafeInteger(value) && value >= 0;
const isId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(value);

// JSON canonicalization must be independent of property insertion order on each PC.
function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + Array.from(value,canonical).join(',') + ']';
  if (value && [Object.prototype,null].includes(Object.getPrototypeOf(value))) {
    return '{' + Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',') + '}';
  }
  throw Error('Replication data must be valid JSON');
}

function sha256(value) {
  return createHash('sha256').update(canonical(value),'utf8').digest('hex');
}

function digestEntry({epoch,seq,previousHash,event,dataDigest = null}) {
  return sha256(['shared-replication-v1',epoch,seq,previousHash,event,dataDigest]);
}

function createReplicationJournal(db,{applyControl=()=>{},stageData=()=>{}}={}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_replication_heads(
      room TEXT PRIMARY KEY, epoch INTEGER NOT NULL, seq INTEGER NOT NULL,
      hash TEXT NOT NULL, highest_epoch INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shared_replication_entries(
      room TEXT NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL,
      committed INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY(room,seq)
    );
    CREATE INDEX IF NOT EXISTS shared_direct_event_request ON shared_room_events(
      room,json_extract(payload,'$.deviceId'),json_extract(payload,'$.requestId')
    );
  `);
  const headRow = db.prepare('SELECT epoch,seq,hash,highest_epoch FROM shared_replication_heads WHERE room=?');
  const insertHead = db.prepare('INSERT INTO shared_replication_heads VALUES(?,?,?,?,?)');
  const updateHead = db.prepare('UPDATE shared_replication_heads SET epoch=?,seq=?,hash=?,highest_epoch=? WHERE room=?');
  const updateEpoch = db.prepare('UPDATE shared_replication_heads SET highest_epoch=MAX(highest_epoch,?) WHERE room=?');
  const getStored = db.prepare('SELECT hash,committed,entry FROM shared_replication_entries WHERE room=? AND seq=?');
  const writeEntry = db.prepare(`
    INSERT INTO shared_replication_entries(room,seq,hash,committed,entry) VALUES(?,?,?,?,?)
    ON CONFLICT(room,seq) DO UPDATE SET hash=excluded.hash, committed=excluded.committed, entry=excluded.entry
    WHERE shared_replication_entries.committed=0
  `);
  const readCommitted = db.prepare('SELECT entry FROM shared_replication_entries WHERE room=? AND seq>? AND committed=1 ORDER BY seq LIMIT ?');
  const previousRequest = db.prepare(`
    SELECT payload FROM shared_room_events
    WHERE room=? AND json_extract(payload,'$.deviceId')=? AND json_extract(payload,'$.requestId')=?
  `);
  const legacy = db.prepare('SELECT seq,event_id,payload FROM shared_room_events WHERE room=? ORDER BY seq');
  const cursor = db.prepare('SELECT cursor FROM shared_room_cursors WHERE room=?');
  const storeEvent = db.prepare('INSERT INTO shared_room_events(room,seq,event_id,payload) VALUES(?,?,?,?)');
  const storeCursor = db.prepare(`
    INSERT INTO shared_room_cursors(room,cursor) VALUES(?,?)
    ON CONFLICT(room) DO UPDATE SET cursor=excluded.cursor
  `);

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const publicHead = ({epoch,seq,hash}) => ({epoch,seq,hash});

  function requireHead(room) {
    const head = headRow.get(room);
    if (!head) throw Error('Replication journal has not been bootstrapped');
    if ((cursor.get(room)?.cursor ?? 0) !== head.seq) throw Error('Shared history advanced outside the replication journal');
    return head;
  }

  function bootstrap(room) {
    if (!isId(room)) throw Error('Invalid shared room');
    return transaction(()=>{
      if (headRow.get(room)) return publicHead(requireHead(room));
      let seq=0, hash=genesisHash;
      for (const row of legacy.iterate(room)) {
        const event=JSON.parse(row.payload);
        if (row.seq!==seq+1 || event?.seq!==row.seq || event?.roomId!==room || event?.eventId!==row.event_id) {
          throw Error('Cannot bootstrap from an incomplete shared history');
        }
        seq=row.seq;
        hash=digestEntry({epoch:0,seq,previousHash:hash,event});
      }
      if ((cursor.get(room)?.cursor ?? 0)!==seq) throw Error('Legacy cursor does not match the shared history');
      insertHead.run(room,0,seq,hash,0);
      return {epoch:0,seq,hash};
    });
  }

  function getHead(room) {
    return publicHead(requireHead(room));
  }

  function observeEpoch(room,epoch) {
    if (!isSequence(epoch) || epoch<1) throw Error('Invalid replication epoch');
    return transaction(()=>{
      requireHead(room);
      updateEpoch.run(epoch,room);
      return getHead(room);
    });
  }

  function validateEntry(room,entry) {
    const {epoch,seq,previousHash,event,hash,dataDigest = null} = entry ?? {};
    if (!isSequence(epoch) || epoch < 1 || !isSequence(seq) || seq < 1 ||
        !isHash(previousHash) || (dataDigest!==null && !isHash(dataDigest)) ||
        !event || event.roomId!==room || event.seq!==seq || !isId(event.eventId) ||
        !['message','revoke','leave'].includes(event.kind)) throw Error('Invalid replication entry');
    if (event.kind==='message' && (!isId(event.deviceId) || !isId(event.requestId) || typeof event.text!=='string'))
      throw Error('Invalid replicated message');
    if ((event.kind==='revoke' && !isId(event.participantId)) || (event.kind==='leave' && !isId(event.deviceId)))
      throw Error('Invalid replicated control entry');
    const normalized = {epoch,seq,previousHash,event,dataDigest};
    const computed = digestEntry(normalized);
    if (hash!==undefined && hash!==computed) throw Error('Replication entry hash does not match its contents');
    return {...normalized,hash:computed};
  }

  function checkRequest(room,entry) {
    const {event} = entry;
    if (event.kind==='message' && previousRequest.get(room,event.deviceId,event.requestId)) {
      throw Error('Replication request was already committed');
    }
  }

  function checkData(room,entry,data) {
    if (entry.dataDigest!==null && (data===undefined || sha256(data)!==entry.dataDigest)) throw Error('Replication data hash does not match');
    // Hooks must use this SQLite connection inside the encompassing transaction.
    const result=stageData(room,entry,data);
    if (result?.then) throw Error('Replication data hook must be synchronous');
  }

  function stage(room,input,data) {
    const entry = validateEntry(room,input);
    return transaction(()=>{
      const head = requireHead(room);
      if (entry.epoch!==head.highest_epoch) throw Error('Unaccepted replication epoch');
      if (entry.seq!==head.seq+1 || entry.previousHash!==head.hash) throw Error('Replication entry is not the next in the committed prefix');
      const stored = getStored.get(room,entry.seq);
      if (stored) {
        const former=JSON.parse(stored.entry);
        if (former.hash===entry.hash) return former;
        if (stored.committed || former.epoch>=entry.epoch) throw Error('Conflicting staged replication entry');
      }
      checkRequest(room,entry);
      checkData(room,entry,data);
      writeEntry.run(room,entry.seq,entry.hash,0,JSON.stringify(entry));
      return entry;
    });
  }

  function pending(room) {
    const {seq} = requireHead(room);
    const row = getStored.get(room,seq+1);
    return row&&!row.committed ? JSON.parse(row.entry) : null;
  }

  function validateCheckpoint(point,head) {
    const {epoch,seq,hash} = point ?? {};
    if (!isSequence(epoch) || epoch<1 || !isSequence(seq) || !isHash(hash)) throw Error('Invalid replication checkpoint');
    if (epoch<head.highest_epoch || seq<head.seq) throw Error('Stale replication checkpoint');
    if (seq===head.seq && hash!==head.hash) throw Error('Conflicting committed replication checkpoint');
  }

  function record(room,entry) {
    checkRequest(room,entry);
    const {event,seq,hash} = entry;
    storeEvent.run(room,seq,event.eventId,JSON.stringify(event));
    if (event.kind!=='message' && applyControl(room,event)?.then) throw Error('Replication control hook must be synchronous');
    writeEntry.run(room,seq,hash,1,JSON.stringify(entry));
  }

  // Recovery can verify several missing entries against one trusted tail hash.
  // No record or cursor is advanced unless the entire prefix validates.
  function recover(room,point,delivered) {
    return transaction(()=>{
      const head = requireHead(room);
      validateCheckpoint(point,head);
      if (!Array.isArray(delivered) || delivered.length!==point.seq-head.seq) throw Error('Incomplete replication recovery prefix');
      let {seq,hash,epoch} = head;
      const validated = [];
      for (const item of delivered) {
        const entry = validateEntry(room,item.entry);
        if (entry.seq!==seq+1 || entry.previousHash!==hash || entry.epoch<epoch || entry.epoch>point.epoch)
          throw Error('Invalid replication recovery chain');
        validated.push({entry,data:item.data});
        ({seq,hash,epoch}=entry);
      }
      if (hash!==point.hash) throw Error('Replication recovery does not match checkpoint hash');
      for (const {entry,data} of validated) {
        const staged = getStored.get(room,entry.seq);
        if (!staged || staged.hash!==entry.hash) checkData(room,entry,data);
        record(room,entry);
      }
      if (seq!==head.seq) storeCursor.run(room,seq);
      updateHead.run(epoch,seq,hash,Math.max(head.highest_epoch,point.epoch),room);
      return {epoch,seq,hash};
    });
  }

  function promote(room,point) {
    const head=requireHead(room);
    validateCheckpoint(point,head);
    if (point.seq===head.seq) return recover(room,point,[]);
    const entry=pending(room);
    if (!entry || entry.seq!==point.seq || entry.hash!==point.hash) throw Error('Checkpoint does not match the staged replication entry');
    return recover(room,point,[{entry}]);
  }

  function read(room,after=0,limit=100) {
    requireHead(room);
    if (!isSequence(after) || !Number.isInteger(limit) || limit<1 || limit>100) throw Error('Invalid replication cursor');
    return readCommitted.all(room,after,limit).map(({entry})=>JSON.parse(entry));
  }

  function findRequest(room,deviceId,requestId) {
    requireHead(room);
    const row=previousRequest.get(room,deviceId,requestId);
    return row?JSON.parse(row.payload):null;
  }

  return {bootstrap,getHead,observeEpoch,stage,pending,promote,recover,read,findRequest};
}

module.exports = {createReplicationJournal,digestEntry,digestData:sha256,genesisHash};

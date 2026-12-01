'use strict';

function normalize(ids) {
  if (!Array.isArray(ids)||!ids.includes('site')||
      ids.some(id=>typeof id!=='string'||!/^[\w-]{1,80}$/.test(id))||
      new Set(ids).size!==ids.length||ids.length<2)
    throw Error('Invalid shared voting configuration');
  return [...ids].sort();
}

const equal=(left,right)=>JSON.stringify(left)===JSON.stringify(right);

// Call apply from the same SQLite transaction that commits the configuration entry.
function createMembershipStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS shared_pc_membership (
    room TEXT PRIMARY KEY, seq INTEGER NOT NULL, current TEXT NOT NULL, next TEXT
  )`);
  const select=db.prepare('SELECT seq,current,next FROM shared_pc_membership WHERE room=?');
  const add=db.prepare('INSERT INTO shared_pc_membership VALUES(?,?,?,NULL) ON CONFLICT(room) DO NOTHING');
  const write=db.prepare('UPDATE shared_pc_membership SET seq=?,current=?,next=? WHERE room=? AND seq=?');

  function read(room) {
    const row=select.get(room);
    return row&&{seq:row.seq,current:JSON.parse(row.current),next:row.next?JSON.parse(row.next):null};
  }

  function bootstrap(room,seq,voters) {
    const current=normalize(voters);
    if (!Number.isSafeInteger(seq)||seq<0) throw Error('Invalid configuration checkpoint');
    add.run(room,seq,JSON.stringify(current));
    const state=read(room);
    if (state.seq===seq&&!equal(state.current,current)) throw Error('Conflicting initial voting configuration');
    return state;
  }

  function apply(room,{seq,kind,voters}) {
    const state=read(room);
    if (!state||!Number.isSafeInteger(seq)||seq<state.seq) throw Error('Stale voting configuration');
    const proposed=normalize(voters);
    if (seq===state.seq) {
      if ((kind==='config_joint'&&equal(state.next,proposed))||
          (kind==='config_final'&&!state.next&&equal(state.current,proposed))) return state;
      throw Error('Conflicting voting configuration entry');
    }
    if (kind==='config_joint'&&!state.next&&!equal(state.current,proposed)) {
      write.run(seq,JSON.stringify(state.current),JSON.stringify(proposed),room,state.seq);
    } else if (kind==='config_final'&&state.next&&equal(state.next,proposed)) {
      write.run(seq,JSON.stringify(proposed),null,room,state.seq);
    } else throw Error('Invalid voting configuration transition');
    return read(room);
  }

  return {bootstrap,read,apply};
}

module.exports={createMembershipStore};

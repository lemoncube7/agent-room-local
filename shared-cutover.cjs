'use strict';

const {randomUUID}=require('node:crypto');

function createCutoverStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS shared_pc_cutover (
    room TEXT PRIMARY KEY, id TEXT NOT NULL, seq INTEGER NOT NULL,
    hash TEXT NOT NULL, phase TEXT NOT NULL
  )`);
  const get=db.prepare('SELECT id AS transitionId,seq AS cutoverSeq,hash AS cutoverHash,phase FROM shared_pc_cutover WHERE room=?');
  const insert=db.prepare(`INSERT INTO shared_pc_cutover VALUES(?,?,?,?,'pending')
    ON CONFLICT(room) DO UPDATE SET id=excluded.id,seq=excluded.seq,hash=excluded.hash,phase='pending'
    WHERE shared_pc_cutover.phase='cancelled'`);
  const finish=db.prepare("UPDATE shared_pc_cutover SET phase=? WHERE room=? AND id=? AND phase='pending'");

  function begin(room, readHead) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current=get.get(room);
      if (!current||current.phase==='cancelled') {
        const {seq,hash}=readHead();
        if (!Number.isSafeInteger(seq)||seq<0||typeof hash!=='string'||!/^[a-f0-9]{64}$/.test(hash))
          throw Error('Invalid shared room cutover checkpoint');
        insert.run(room,randomUUID(),seq,hash);
      }
      const result=get.get(room);
      db.exec('COMMIT');
      return result;
    } catch(error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function reconcile(room, status) {
    const current=get.get(room);
    if (!current||current.phase!=='pending'||status?.transitionId!==current.transitionId) return current;
    if (status.phase==='active') {
      if (status.cutoverSeq!==current.cutoverSeq||status.cutoverHash!==current.cutoverHash)
        throw Error('Site cutover checkpoint differs from the frozen room');
      finish.run('active',room,current.transitionId);
    } else if(status.phase==='cancelled') {
      // Only an authoritative cancellation tombstone rules out a delayed commit.
      finish.run('cancelled',room,current.transitionId);
    }
    return get.get(room);
  }

  function legacyWritable(room) {
    const current=get.get(room);
    return !current||current.phase==='cancelled';
  }

  return {begin,reconcile,legacyWritable,status:room=>get.get(room)};
}

module.exports={createCutoverStore};

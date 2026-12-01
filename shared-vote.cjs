'use strict';

function majority(voters, votes) {
  const members = new Set(voters);
  let count = 0;
  for (const voter of members) if (votes.has(voter)) count++;
  return members.size > 0 && count > members.size / 2;
}

function hasVoteQuorum(configuration, voters) {
  const votes = new Set(voters);
  return majority(configuration.current, votes) &&
    (!configuration.next || majority(configuration.next, votes));
}

const validIndex = value => Number.isSafeInteger(value) && value >= 0;
function validPoint(point) {
  return point && validIndex(point.term) && validIndex(point.seq) &&
    typeof point.hash === 'string' && /^[a-f0-9]{64}$/.test(point.hash);
}

// Transport must authenticate candidateId and supply the current configuration
// and local log points from durable local state, never from the request.
function createVoteStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS shared_pc_votes (
    room TEXT PRIMARY KEY, term INTEGER NOT NULL, candidate TEXT
  )`);
  const get = db.prepare('SELECT term,candidate FROM shared_pc_votes WHERE room=?');
  const advance = db.prepare(`INSERT INTO shared_pc_votes VALUES(?,?,NULL)
    ON CONFLICT(room) DO UPDATE SET term=excluded.term,candidate=NULL
    WHERE excluded.term>shared_pc_votes.term`);
  const vote = db.prepare(`UPDATE shared_pc_votes SET candidate=? WHERE room=? AND term=?
    AND (candidate IS NULL OR candidate=?)`);
  const read = room => get.get(room) || {term:0,candidate:null};
  function observeTerm(room, term) {
    if (!validIndex(term)) throw Error('Invalid consensus term');
    advance.run(room,term);
    return read(room);
  }

  function requestVote(room, {self, configuration, committed, tail}, request) {
    const {term,candidateId,last,prefix} = request;
    const members = new Set([...configuration.current,...(configuration.next||[])]);
    if (!validIndex(term) || term===0 || !members.has(self) || candidateId==='site' ||
        !members.has(candidateId) || !validPoint(last) || !validPoint(prefix) ||
        !validPoint(tail) || !validPoint(committed) || last.term>term || last.seq<prefix.seq)
      return {term:read(room).term,granted:false};

    db.exec('BEGIN IMMEDIATE');
    try {
      const state = observeTerm(room,term);
      const currentPrefix = prefix.seq===committed.seq && prefix.hash===committed.hash &&
        prefix.term===committed.term;
      const fresh = last.term>tail.term || (last.term===tail.term && last.seq>=tail.seq);
      const sameTail = last.seq!==tail.seq || last.term!==tail.term || last.hash===tail.hash;
      const granted = state.term===term && currentPrefix && fresh && sameTail &&
        vote.run(candidateId,room,term,candidateId).changes===1;
      db.exec('COMMIT');
      return {term:state.term,granted};
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {read,observeTerm,requestVote};
}

module.exports={createVoteStore,hasVoteQuorum};

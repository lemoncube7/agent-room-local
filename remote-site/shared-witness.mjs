const initialized=new WeakMap();
const validId=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(value);
const validIndex=value=>Number.isSafeInteger(value)&&value>=0;
const validHash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const json=(db,sql,...args)=>db.prepare(sql).bind(...args);

const schema=[
  'CREATE TABLE IF NOT EXISTS shared_witness_terms(room TEXT PRIMARY KEY,term INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS shared_witness_votes(room TEXT NOT NULL,term INTEGER NOT NULL,candidate TEXT NOT NULL,configuration_hash TEXT NOT NULL,request_hash TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(room,term))'
];

function ensureSchema(db){
  if(!initialized.has(db)){
    initialized.set(db,db.batch(schema.map(sql=>db.prepare(sql)))
      .catch(error=>{initialized.delete(db);throw error;}));
  }
  return initialized.get(db);
}

async function voteDigest({room,term,candidateId,configurationHash,last,committed}){
  const value=JSON.stringify(['shared-witness-v1',room,term,candidateId,configurationHash,
    last.term,last.seq,last.hash,committed.term,committed.seq,committed.hash]);
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
}

/**
 * Record the Site witness's vote. Membership and authentication are checked by
 * the caller; the candidate must be in the exact voter configuration it names.
 * The D1 batch serializes term advancement and the unique (room, term) vote.
 */
export async function castWitnessVote(db,{
  room,candidateId,term,configurationHash,voters,last,committed,now=Date.now()
}){
  await ensureSchema(db);
  if(!validId(room)||!validId(candidateId)||!validIndex(term)||term<1||
    !validHash(configurationHash)||!Array.isArray(voters)||!voters.every(validId)||
    !validIndex(now)||!last||!committed||
    !validIndex(last.term)||!validIndex(last.seq)||!validHash(last.hash)||
    !validIndex(committed.term)||!validIndex(committed.seq)||!validHash(committed.hash))
    throw Error('Invalid Site witness vote request');

  const configuration=new Set(voters);
  if(configuration.size!==voters.length||!configuration.has('site')||!configuration.has(candidateId))
    return {term:await currentTerm(db,room),granted:false,reason:'candidate_not_voter'};
  const upToDate=last.term<=term&&last.seq>=committed.seq&&
    (last.seq!==committed.seq||last.hash===committed.hash);
  if(!upToDate)return {term:await currentTerm(db,room),granted:false,reason:'candidate_log_stale'};

  const requestHash=await voteDigest({room,term,candidateId,configurationHash,last,committed});
  const [,voteWrite,termResult,voteResult]=await db.batch([
    json(db,'INSERT INTO shared_witness_terms(room,term) VALUES(?,?) '+
      'ON CONFLICT(room) DO UPDATE SET term=excluded.term WHERE excluded.term>shared_witness_terms.term',room,term),
    json(db,'INSERT INTO shared_witness_votes(room,term,candidate,configuration_hash,request_hash,created_at) '+
      'SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM shared_witness_terms WHERE room=? AND term=?) '+
      'ON CONFLICT(room,term) DO NOTHING',room,term,candidateId,configurationHash,requestHash,now,room,term),
    json(db,'SELECT term FROM shared_witness_terms WHERE room=?',room),
    json(db,'SELECT candidate,configuration_hash AS configurationHash,request_hash AS requestHash '+
      'FROM shared_witness_votes WHERE room=? AND term=?',room,term)
  ]);
  const current=termResult?.results?.[0]?.term;
  const stored=voteResult?.results?.[0];
  const exact=stored?.candidate===candidateId&&stored?.configurationHash===configurationHash&&stored?.requestHash===requestHash;
  const granted=current===term&&exact;
  const changes=Number(voteWrite?.meta?.changes??voteWrite?.meta?.rows_written??0);
  return {term:current??0,granted,
    ...(granted?(changes===0?{retry:true}:{}):stored?{reason:'term_already_voted'}:
      current!==term?{reason:'stale_term'}:{reason:'vote_not_recorded'})};
}

async function currentTerm(db,room){
  await ensureSchema(db);
  const row=await db.prepare('SELECT term FROM shared_witness_terms WHERE room=?').bind(room).first();
  return row?.term??0;
}

export async function readWitnessVote(db,room,term){
  await ensureSchema(db);
  if(!validId(room)||!validIndex(term))throw Error('Invalid Site witness vote cursor');
  const [termRow,voteRow]=await db.batch([
    json(db,'SELECT term FROM shared_witness_terms WHERE room=?',room),
    json(db,'SELECT candidate,configuration_hash AS configurationHash,request_hash AS requestHash,created_at AS createdAt '+
      'FROM shared_witness_votes WHERE room=? AND term=?',room,term)
  ]);
  return {term:termRow?.results?.[0]?.term??0,vote:voteRow?.results?.[0]??null};
}

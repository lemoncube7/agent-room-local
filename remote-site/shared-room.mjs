import {readBody} from './handler.mjs';
import {castWitnessVote} from './shared-witness.mjs';

const schema=[
  'CREATE TABLE IF NOT EXISTS shared_rooms(id TEXT PRIMARY KEY,name TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS shared_people(id TEXT PRIMARY KEY,room TEXT NOT NULL,name TEXT NOT NULL,role TEXT NOT NULL,revoked INTEGER)',
  'CREATE TABLE IF NOT EXISTS shared_devices(id TEXT PRIMARY KEY,participant TEXT NOT NULL,name TEXT NOT NULL,key_hash TEXT NOT NULL UNIQUE,revoked INTEGER)',
  'CREATE TABLE IF NOT EXISTS shared_invites(hash TEXT PRIMARY KEY,room TEXT NOT NULL,expires INTEGER NOT NULL,consumed_by TEXT)',
  'CREATE TABLE IF NOT EXISTS shared_events(room TEXT NOT NULL,seq INTEGER NOT NULL,id TEXT NOT NULL UNIQUE,request TEXT NOT NULL,participant TEXT NOT NULL,device TEXT NOT NULL,name TEXT NOT NULL,text TEXT NOT NULL,created TEXT NOT NULL,PRIMARY KEY(room,seq),UNIQUE(room,device,request))',
  'CREATE TABLE IF NOT EXISTS shared_hosts(room TEXT PRIMARY KEY,device TEXT NOT NULL,legacy_end INTEGER NOT NULL,fingerprint TEXT NOT NULL,candidates TEXT NOT NULL,expires_at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS shared_pending(position INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,room TEXT NOT NULL,device TEXT NOT NULL,request TEXT NOT NULL,text TEXT NOT NULL,UNIQUE(room,device,request))',
  'CREATE TABLE IF NOT EXISTS shared_elections(room TEXT PRIMARY KEY,leader TEXT,epoch INTEGER NOT NULL,lease_until INTEGER NOT NULL,seq INTEGER NOT NULL,hash TEXT NOT NULL,receipt TEXT)',
  'CREATE TABLE IF NOT EXISTS shared_election_nodes(room TEXT NOT NULL,device TEXT NOT NULL,fingerprint TEXT NOT NULL,candidates TEXT NOT NULL,first_seen INTEGER NOT NULL,seen INTEGER NOT NULL,seq INTEGER NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(room,device))',
  'CREATE TABLE IF NOT EXISTS shared_replica_acks(room TEXT NOT NULL,device TEXT NOT NULL,epoch INTEGER NOT NULL,seq INTEGER NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(room,device))',
  'CREATE TABLE IF NOT EXISTS shared_backup(room TEXT NOT NULL,seq INTEGER NOT NULL,hash TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(room,seq))'
];
const initialized=new WeakMap();
function ensureSchema(db){
  if(!initialized.has(db)){
    initialized.set(db,db.batch(schema.map(sql=>db.prepare(sql)))
      .then(()=>db.prepare('CREATE INDEX IF NOT EXISTS shared_pending_by_room ON shared_pending(room,position)').run())
      .catch(error=>{initialized.delete(db);throw error;}));
  }
  return initialized.get(db);
}
const json=(value,status=200)=>Response.json(value,{status,headers:{'Cache-Control':'no-store'}});
const fail=(status,code,message)=>json({error:{code,message}},status);
const id=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(value);
const text=(value,max)=>typeof value==='string'&&value.trim().length>0&&value.length<=max;
const secret=()=>Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
const validSecret=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const hash=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),b=>b.toString(16).padStart(2,'0')).join('');
const credentialQuery='SELECT p.id participantId,p.room,p.name,p.role,p.revoked memberRevoked,d.id deviceId,d.revoked deviceRevoked FROM shared_devices d JOIN shared_people p ON p.id=d.participant WHERE d.key_hash=?';
const eventColumns="room AS roomId,seq,id AS eventId,request AS requestId,'message' AS kind,participant AS authorId,device AS deviceId,NULL AS agentId,name AS displayName,text,created AS createdAt";
const enabledDevice='EXISTS (SELECT 1 FROM shared_devices d JOIN shared_people p ON p.id=d.participant WHERE d.id=? AND p.room=? AND d.revoked IS NULL AND p.revoked IS NULL)';
const ownerOnly=who=>who.role==='owner';
const hostExists='EXISTS (SELECT 1 FROM (SELECT room FROM shared_hosts UNION ALL SELECT room FROM shared_elections) h WHERE h.room=?)';
const primaryHost='EXISTS (SELECT 1 FROM shared_hosts WHERE room=? AND device=?)';
const hostColumns='device AS deviceId,fingerprint,candidates,expires_at AS expiresAt,legacy_end AS legacyEnd';
const queueColumns='q.id AS queueId,d.id AS deviceId,p.id AS authorId,p.name AS displayName,q.request AS requestId,q.text, (d.revoked IS NOT NULL OR p.revoked IS NOT NULL) AS revoked';
const hostRequired=()=>fail(409,'host_mode_required','Update Agent Room to send messages in this shared room.');
const validMessage=body=>body.kind==='message'&&id(body.requestId)&&text(body.text,8000);
const hostData=row=>row?{...row,candidates:JSON.parse(row.candidates)}:null;
const electionTtl=25000;
const prefixHash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const sequence=value=>Number.isSafeInteger(value)&&value>=0;
const liveNode='n.seen>? AND d.revoked IS NULL AND p.revoked IS NULL';
const nodeMembers='shared_election_nodes n JOIN shared_devices d ON d.id=n.device JOIN shared_people p ON p.id=d.participant';
const electionColumns='leader,epoch,lease_until,seq,hash';
const currentLeader='EXISTS (SELECT 1 FROM shared_elections WHERE room=? AND leader=? AND epoch=? AND lease_until>?)';

function normalizeCandidates(candidates){
  if(!Array.isArray(candidates)||candidates.length<1||candidates.length>12)return null;
  const result=[];
  const seen=new Set();
  for(const candidate of candidates){
    const {kind,origin}=candidate||{};
    if(typeof origin!=='string'||origin.length>240)return null;
    let url;
    try{url=new URL(origin);}catch{return null;}
    if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash||
      (origin!==url.origin&&origin!==url.origin+'/'))return null;
    const ip=/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(url.hostname);
    const first=Number(ip?.[1]),second=Number(ip?.[2]);
    const lan=first===10||(first===172&&second>=16&&second<=31)||(first===192&&second===168)||(first===169&&second===254);
    const tailscale=(first===100&&second>=64&&second<=127)||/^[a-z0-9.-]+\.ts\.net$/.test(url.hostname);
    const tunnel=/^[a-z0-9-]+\.trycloudflare\.com$/.test(url.hostname)&&!url.port;
    if(!(kind==='lan'&&lan||kind==='tailscale'&&tailscale||kind==='tunnel'&&tunnel))return null;
    if(!seen.has(url.origin)){
      result.push({kind,origin:url.origin});
      seen.add(url.origin);
    }
  }
  return result;
}

export async function handleSharedRoom(request,db,ownerAuthorized=false){
  const url=new URL(request.url);
  if(!url.pathname.startsWith('/api/shared/v1/'))return fail(404,'not_found','Unknown shared room route.');
  const parts=url.pathname.slice('/api/shared/v1/'.length).split('/');
  const [,roomId,resource,target]=parts;
  if(parts[0]!=='rooms'||parts.length>4||(parts.length>1&&!id(roomId))||(parts.length>3&&!id(target)))return fail(404,'not_found','Unknown shared room route.');
  const method=request.method;
  let body;
  if(method==='POST'||method==='PUT'){
    try{body=await readBody(request,65536);}catch{return fail(400,'invalid_payload','Invalid request body.');}
    if(!body||typeof body!=='object'||Array.isArray(body))return fail(400,'invalid_payload','Invalid request body.');
  }
  await ensureSchema(db);
  const prepare=(sql,...args)=>db.prepare(sql).bind(...args);
  if(!roomId&&parts.length===1&&method==='POST'){
    if(!ownerAuthorized)return fail(403,'forbidden','Worker owner sign-in required.');
    if(!text(body.name,70)||!text(body.displayName,70)||!text(body.deviceName,70))return fail(400,'invalid_name','Enter valid room and participant names.');
    const roomId=crypto.randomUUID(),participantId=crypto.randomUUID(),deviceId=crypto.randomUUID(),deviceKey=secret();
    await db.batch([
      prepare('INSERT INTO shared_rooms VALUES(?,?)',roomId,body.name.trim()),
      prepare("INSERT INTO shared_people(id,room,name,role) VALUES(?,?,?,'owner')",participantId,roomId,body.displayName.trim()),
      prepare('INSERT INTO shared_devices(id,participant,name,key_hash) VALUES(?,?,?,?)',deviceId,participantId,body.deviceName.trim(),await hash(deviceKey))
    ]);
    return json({roomId,participantId,deviceId,deviceKey},201);
  }
  if(!roomId||!resource)return fail(404,'not_found','Unknown shared room route.');
  if(resource==='join'&&!target&&method==='POST'){
    if(!validSecret(body.inviteToken)||!text(body.displayName,70)||!text(body.deviceName,70))return fail(400,'invalid_invite','Invalid invitation or participant details.');
    const inviteHash=await hash(body.inviteToken),now=Date.now();
    const participantId=crypto.randomUUID(),deviceId=crypto.randomUUID(),deviceKey=secret();
    const [claimed]=await db.batch([
      prepare('UPDATE shared_invites SET consumed_by=? WHERE hash=? AND room=? AND expires>? AND consumed_by IS NULL',participantId,inviteHash,roomId,now),
      prepare("INSERT INTO shared_people(id,room,name,role) SELECT ?,?,?,'participant' WHERE EXISTS (SELECT 1 FROM shared_invites WHERE hash=? AND room=? AND consumed_by=?)",participantId,roomId,body.displayName.trim(),inviteHash,roomId,participantId),
      prepare('INSERT INTO shared_devices(id,participant,name,key_hash) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM shared_people WHERE id=? AND room=?)',deviceId,participantId,body.deviceName.trim(),await hash(deviceKey),participantId,roomId)
    ]);
    if(!claimed.meta.changes){
      const invite=await prepare('SELECT expires,consumed_by FROM shared_invites WHERE hash=? AND room=?',inviteHash,roomId).first();
      if(invite?.consumed_by)return fail(409,'invite_spent','This invitation has been used.');
      if(invite?.expires<=now)return fail(410,'invite_expired','The invitation expired.');
      return fail(401,'invalid_invite','The invitation was not found.');
    }
    return json({roomId,participantId,deviceId,deviceKey},201);
  }
  const bearer=/^Bearer ([a-f0-9]{64})$/i.exec(request.headers.get('authorization')||'')?.[1];
  const who=bearer?await prepare(credentialQuery,await hash(bearer)).first():null;
  if(!who)return fail(401,'unauthorized','Shared room device key required.');
  if(who.room!==roomId||who.memberRevoked!=null||who.deviceRevoked!=null)return fail(403,'forbidden','This device has no access to the room.');
  async function electionState(now){
    const checkpoint=await prepare('SELECT '+electionColumns+' FROM shared_elections WHERE room=? AND '+enabledDevice,
      roomId,who.deviceId,roomId).first();
    if(!checkpoint)return {mode:'legacy',leader:null,epoch:0,leaseExpiresAt:0,seq:0,hash:null,eligible:[],peers:[],backupCount:0};
    const {results}=await prepare('SELECT n.device AS deviceId,n.fingerprint,n.candidates,n.seq AS lastSeq,n.hash AS lastHash FROM '+nodeMembers+
      ' WHERE n.room=? AND '+liveNode+' ORDER BY n.first_seen,n.device',roomId,now-electionTtl).all();
    const peers=results.map(peer=>({...peer,candidates:JSON.parse(peer.candidates)}));
    const leader=checkpoint.lease_until>now?peers.find(peer=>peer.deviceId===checkpoint.leader)||null:null;
    const {n:backupCount}=await prepare('SELECT COUNT(*) AS n FROM shared_backup WHERE room=?',roomId).first();
    return {mode:'mesh',leader,epoch:checkpoint.epoch,leaseExpiresAt:leader?checkpoint.lease_until:0,seq:checkpoint.seq,
      hash:checkpoint.hash,eligible:peers.map(peer=>peer.deviceId),peers,backupCount};
  }
  if(resource==='witness-vote'&&!target&&method==='POST'){
    const {term,last,prefixHash:committedPrefixHash}=body;
    if(!sequence(term)||term<1||!last||!sequence(last.term)||!sequence(last.seq)||!prefixHash(last.hash)||
      !prefixHash(committedPrefixHash))
      return fail(400,'invalid_witness_vote','A term, candidate log point and committed-prefix hash are required.');
    const checkpoint=await prepare('SELECT epoch,seq,hash FROM shared_elections WHERE room=?',roomId).first();
    if(!checkpoint)return fail(409,'election_required','The room has not enabled PC election mode.');
    if(term<=checkpoint.epoch)return fail(409,'stale_term','The Site witness only votes in a newer election term.');
    const {results:devices}=await prepare('SELECT d.id AS id FROM shared_devices d JOIN shared_people p ON p.id=d.participant '+
      'WHERE p.room=? AND d.revoked IS NULL AND p.revoked IS NULL ORDER BY d.id',roomId).all();
    const voters=[...devices.map(device=>device.id),'site'];
    const configurationHash=await hash(JSON.stringify(voters));
    if(committedPrefixHash!==checkpoint.hash||last.seq<checkpoint.seq||
      (last.seq===checkpoint.seq&&last.hash!==checkpoint.hash))
      return fail(409,'candidate_log_stale','The candidate does not contain the Site committed prefix.');
    const result=await castWitnessVote(db,{
      room:roomId,candidateId:who.deviceId,term,configurationHash,voters,
      last:{term:last.term,seq:last.seq,hash:last.hash},
      committed:{term:checkpoint.epoch,seq:checkpoint.seq,hash:checkpoint.hash}
    });
    return result.granted?json({term:result.term,granted:true,...(result.retry?{retry:true}:{})}):
      fail(409,result.reason||'vote_denied','The Site witness denied this election vote.');
  }
  if(resource==='election'&&!target&&method==='POST'){
    const {fingerprint,lastSeq,lastHash,activate}=body;
    const candidates=normalizeCandidates(body.candidates);
    if(!prefixHash(fingerprint)||!sequence(lastSeq)||!prefixHash(lastHash)||!candidates)
      return fail(400,'invalid_election','A certificate fingerprint, HTTPS candidates and committed cursor are required.');
    if(activate===true){
      if(!ownerOnly(who))return fail(403,'forbidden','Only the room owner can enable election mode.');
      // An old direct host can write without Site. It needs a separate handover before opting in.
      await prepare('INSERT OR IGNORE INTO shared_elections(room,leader,epoch,lease_until,seq,hash) '+
        'SELECT ?,NULL,0,0,?,? WHERE NOT '+hostExists+
        ' AND ?=(SELECT COALESCE(MAX(seq),0) FROM shared_events WHERE room=?) AND '+enabledDevice,
        roomId,lastSeq,lastHash,roomId,lastSeq,roomId,who.deviceId,roomId).run();
    }
    const now=Date.now(),cutoff=now-electionTtl;
    await db.batch([
      prepare('INSERT INTO shared_election_nodes(room,device,fingerprint,candidates,first_seen,seen,seq,hash) '+
        'SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM shared_elections WHERE room=?) AND '+enabledDevice+
        ' ON CONFLICT(room,device) DO UPDATE SET fingerprint=excluded.fingerprint,candidates=excluded.candidates,'+
        'seen=excluded.seen,seq=excluded.seq,hash=excluded.hash',
        roomId,who.deviceId,fingerprint,JSON.stringify(candidates),now,now,lastSeq,lastHash,roomId,who.deviceId,roomId),
      prepare('UPDATE shared_elections SET lease_until=? WHERE room=? AND leader=? AND lease_until>? AND seq=? AND hash=? AND '+
        enabledDevice,now+electionTtl,roomId,who.deviceId,now,lastSeq,lastHash,who.deviceId,roomId),
      prepare('WITH candidate AS MATERIALIZED (SELECT n.device FROM '+nodeMembers+
        ' JOIN shared_elections e ON e.room=n.room AND e.seq=n.seq AND e.hash=n.hash'+
        ' WHERE n.room=? AND '+liveNode+' ORDER BY n.first_seen,n.device LIMIT 1) '+
        'UPDATE shared_elections SET leader=(SELECT device FROM candidate),epoch=epoch+1,lease_until=?'+
        ' WHERE room=? AND (lease_until<=? OR NOT EXISTS(SELECT 1 FROM '+nodeMembers+
        ' WHERE n.room=shared_elections.room AND n.device=shared_elections.leader AND '+liveNode+'))'+
        ' AND EXISTS(SELECT 1 FROM candidate) AND '+enabledDevice,
        roomId,cutoff,now+electionTtl,roomId,now,cutoff,who.deviceId,roomId)
    ]);
    const status=await electionState(now);
    if(activate===true&&status.mode==='legacy')
      return fail(409,'migration_required','Fetch the legacy history or complete the old direct host handover first.');
    return json(status);
  }
  if(resource==='checkpoint'&&!target&&method==='GET')return json(await electionState(Date.now()));
  if(resource==='replica-ack'&&!target&&method==='POST'){
    const {epoch,seq,hash}=body;
    if(!sequence(epoch)||!sequence(seq)||!prefixHash(hash))
      return fail(400,'invalid_replica_ack','A valid epoch, sequence and hash are required.');
    const now=Date.now();
    const saved=await prepare('INSERT INTO shared_replica_acks(room,device,epoch,seq,hash) '+
      'SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM shared_elections e JOIN shared_election_nodes n'+
      ' ON n.room=e.room AND n.seq=e.seq AND n.hash=e.hash'+
      ' WHERE e.room=? AND e.epoch=? AND e.seq+1=? AND e.leader<>? AND e.lease_until>? AND n.device=? AND n.seen>?) AND '+enabledDevice+
      ' ON CONFLICT(room,device) DO UPDATE SET epoch=excluded.epoch,seq=excluded.seq,hash=excluded.hash'+
      ' WHERE shared_replica_acks.epoch<excluded.epoch OR shared_replica_acks.seq<excluded.seq OR shared_replica_acks.hash=excluded.hash',
      roomId,who.deviceId,epoch,seq,hash,roomId,epoch,seq,who.deviceId,now,who.deviceId,now-electionTtl,who.deviceId,roomId).run();
    if(!saved.meta.changes)return fail(409,'replica_ack_conflict','The proposal is stale or conflicts with an earlier acknowledgement.');
    return json({ok:true});
  }
  if(resource==='checkpoint'&&!target&&method==='POST'){
    const {epoch,previousSeq,previousHash,seq,hash,backup}=body;
    const solo=backup!==undefined;
    if(!sequence(epoch)||!sequence(previousSeq)||!sequence(seq)||seq!==previousSeq+1||
      !prefixHash(previousHash)||!prefixHash(hash)||hash===previousHash||
      (solo&&(!backup||typeof backup!=='object'||Array.isArray(backup))))
      return fail(400,'invalid_checkpoint','A consecutive sequence, epoch and hash chain are required.');
    const now=Date.now(),cutoff=now-electionTtl,receipt=crypto.randomUUID();
    const population='(SELECT COUNT(*) FROM '+nodeMembers+' WHERE n.room=shared_elections.room AND '+liveNode+')';
    const followers='(SELECT COUNT(*) FROM '+nodeMembers+
      ' JOIN shared_replica_acks a ON a.room=n.room AND a.device=n.device'+
      ' WHERE n.room=shared_elections.room AND n.device<>shared_elections.leader AND '+liveNode+
      ' AND a.epoch=shared_elections.epoch AND a.seq=? AND a.hash=?)';
    const quorum=solo?population+'=1':population+'>1 AND 1+'+followers+'>'+population+'/2.0';
    const update=prepare('UPDATE shared_elections SET seq=?,hash=?,receipt=? WHERE room=? AND leader=? AND epoch=?'+
      ' AND lease_until>? AND seq=? AND hash=? AND '+enabledDevice+
      ' AND EXISTS(SELECT 1 FROM shared_election_nodes WHERE room=? AND device=? AND seen>?) AND '+quorum,
      seq,hash,receipt,roomId,who.deviceId,epoch,now,previousSeq,previousHash,who.deviceId,roomId,
      roomId,who.deviceId,cutoff,...(solo?[cutoff]:[cutoff,cutoff,seq,hash,cutoff]));
    const [changed]=solo?await db.batch([update,prepare('INSERT INTO shared_backup(room,seq,hash,payload) '+
      'SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM shared_elections WHERE room=? AND receipt=?)',
      roomId,seq,hash,JSON.stringify(backup),roomId,receipt)]):[await update.run()];
    if(!changed.meta.changes)return fail(409,'checkpoint_conflict','The epoch, prior cursor or durable replica confirmation no longer matches.');
    return json({epoch,seq,hash});
  }
  if(resource==='backup'&&!target&&method==='GET'){
    const after=Number(url.searchParams.get('after')??0);
    if(!sequence(after))return fail(400,'invalid_cursor','A valid backup cursor is required.');
    const {results}=await prepare('SELECT seq,hash,payload FROM shared_backup WHERE room=? AND seq>? AND '+enabledDevice+
      ' ORDER BY seq LIMIT 100',roomId,after,who.deviceId,roomId).all();
    return json({items:results.map(({seq,hash,payload})=>({seq,hash,backup:JSON.parse(payload)}))});
  }
  if(resource==='backup'&&target&&method==='DELETE'){
    const through=Number(target),epoch=Number(url.searchParams.get('epoch')??-1),hash=url.searchParams.get('hash');
    if(!sequence(through)||!sequence(epoch)||!prefixHash(hash))
      return fail(400,'invalid_backup_cursor','A committed sequence, epoch and hash are required.');
    const now=Date.now();
    const removed=await prepare('DELETE FROM shared_backup WHERE room=? AND seq<=? AND '+currentLeader+
      ' AND EXISTS(SELECT 1 FROM shared_elections WHERE room=? AND seq=? AND hash=?)'+
      ' AND EXISTS(SELECT 1 FROM '+nodeMembers+' WHERE n.room=? AND n.device<>? AND '+liveNode+' AND n.seq=? AND n.hash=?)'+
      ' AND '+enabledDevice,roomId,through,roomId,who.deviceId,epoch,now,roomId,through,hash,
      roomId,who.deviceId,now-electionTtl,through,hash,who.deviceId,roomId).run();
    if(!removed.meta.changes)return fail(409,'backup_not_replicated','A current replica must confirm the exact checkpoint before cleanup.');
    return json({deleted:removed.meta.changes});
  }
  if(resource==='host'&&!target){
    if(method==='GET'){
      const roomHost=await prepare('SELECT '+hostColumns+' FROM shared_hosts WHERE room=? AND '+enabledDevice,roomId,who.deviceId,roomId).first();
      return json({host:hostData(roomHost)});
    }
    if(method==='PUT'){
      if(!ownerOnly(who))return fail(403,'forbidden','Only the room owner can publish the host.');
      const {fingerprint,legacyEnd}=body;
      const candidates=normalizeCandidates(body.candidates);
      if(typeof fingerprint!=='string'||!/^[a-f0-9]{64}$/i.test(fingerprint)||!candidates||!Number.isSafeInteger(legacyEnd)||legacyEnd<0)
        return fail(400,'invalid_host','A certificate fingerprint, address candidates and legacy cursor are required.');
      // This write and the legacy event insert share a write barrier. The host
      // can only start at the exact cursor it has already durably imported.
      const written=await prepare('INSERT INTO shared_hosts(room,device,legacy_end,fingerprint,candidates,expires_at) '+
        'SELECT ?,?,?,?,?,? WHERE (SELECT COALESCE(MAX(seq),0) FROM shared_events WHERE room=?)=? AND '+enabledDevice+
        ' AND NOT EXISTS(SELECT 1 FROM shared_elections WHERE room=?)'+
        ' ON CONFLICT(room) DO UPDATE SET fingerprint=excluded.fingerprint,candidates=excluded.candidates,expires_at=excluded.expires_at '+
        'WHERE shared_hosts.device=excluded.device AND shared_hosts.legacy_end=excluded.legacy_end',
        roomId,who.deviceId,legacyEnd,fingerprint.toLowerCase(),JSON.stringify(candidates),Date.now()+45000,roomId,legacyEnd,who.deviceId,roomId,roomId).run();
      if(!written.meta.changes)return fail(409,'legacy_cursor_mismatch','Synchronize the legacy room history before activating its host.');
      const roomHost=await prepare('SELECT '+hostColumns+' FROM shared_hosts WHERE room=?',roomId).first();
      return json({host:hostData(roomHost)});
    }
  }
  if(resource==='roster'&&!target&&method==='GET'){
    // Every PC can become the hub, so once election mode is active members may read the device key hashes too.
    if(!ownerOnly(who)&&!await prepare('SELECT 1 AS active FROM shared_elections WHERE room=?',roomId).first())
      return fail(403,'forbidden','Only the room owner can read device credentials.');
    const {results}=await prepare('SELECT d.id AS deviceId,p.id AS participantId,p.name AS displayName,d.key_hash AS keyHash,'+
      '(d.revoked IS NOT NULL OR p.revoked IS NOT NULL) AS revoked FROM shared_devices d JOIN shared_people p ON p.id=d.participant '+
      'WHERE p.room=? AND '+enabledDevice,roomId,who.deviceId,roomId).all();
    return json({devices:results.map(device=>({...device,revoked:Boolean(device.revoked)}))});
  }
  if(resource==='queue'){
    if(method==='POST'&&!target){
      if(!validMessage(body))return fail(400,'invalid_event','A message and a valid request ID are required.');
      const queueId=crypto.randomUUID();
      const queued=await prepare('INSERT INTO shared_pending(id,room,device,request,text) '+
        'SELECT ?,?,?,?,? WHERE '+hostExists+' AND '+enabledDevice+
        ' ON CONFLICT(room,device,request) DO UPDATE SET id=shared_pending.id WHERE shared_pending.text=excluded.text RETURNING id AS queueId',
        queueId,roomId,who.deviceId,body.requestId,body.text,roomId,who.deviceId,roomId).first();
      if(!queued){
        const current=await prepare('SELECT 1 AS active WHERE '+hostExists+' AND '+enabledDevice,roomId,who.deviceId,roomId).first();
        return current?fail(409,'request_conflict','Request ID already used for another message.'):
          fail(409,'host_not_active','This room has no available host mode.');
      }
      return json({queueId:queued.queueId,requestId:body.requestId},202);
    }
    const elected=await prepare('SELECT epoch FROM shared_elections WHERE room=?',roomId).first();
    let queueHost=primaryHost,hostArgs=[roomId,who.deviceId];
    if(elected){
      const epoch=Number(url.searchParams.get('epoch')??-1);
      const now=Date.now();
      if(!sequence(epoch)||epoch!==elected.epoch||
        !await prepare('SELECT 1 AS active WHERE '+currentLeader,roomId,who.deviceId,epoch,now).first())
        return fail(409,'queue_host_changed','The current hub and epoch are required to consume queued messages.');
      queueHost=currentLeader;
      hostArgs=[roomId,who.deviceId,epoch,now];
    }else if(!ownerOnly(who))return fail(403,'forbidden','Only the room host can consume queued messages.');
    if(method==='GET'&&!target){
      const {results}=await prepare('SELECT '+queueColumns+' FROM shared_pending q JOIN shared_devices d ON d.id=q.device '+
        'JOIN shared_people p ON p.id=d.participant WHERE q.room=? AND '+queueHost+' AND '+enabledDevice+' ORDER BY q.position LIMIT 100',
        roomId,...hostArgs,who.deviceId,roomId).all();
      return json({items:results.map(item=>({...item,revoked:Boolean(item.revoked)}))});
    }
    if(method==='DELETE'&&target){
      await prepare('DELETE FROM shared_pending WHERE room=? AND id=? AND '+queueHost+' AND '+enabledDevice,
        roomId,target,...hostArgs,who.deviceId,roomId).run();
      return json({ok:true});
    }
  }
  if(resource==='invites'&&!target&&method==='POST'){
    if(!ownerOnly(who))return fail(403,'forbidden','Only the room owner can issue invitations.');
    const ttl=body.expiresInSeconds??600;
    if(!Number.isInteger(ttl)||ttl<1||ttl>86400)return fail(400,'invalid_expiry','Use a duration of 1 to 86400 seconds.');
    const inviteToken=secret(),expires=Date.now()+ttl*1000;
    const result=await prepare('INSERT INTO shared_invites(hash,room,expires) SELECT ?,?,? WHERE '+enabledDevice,await hash(inviteToken),roomId,expires,who.deviceId,roomId).run();
    if(!result.meta.changes)return fail(403,'forbidden','Device access was revoked.');
    return json({inviteToken,expiresAt:new Date(expires).toISOString()},201);
  }
  if(resource==='events'&&!target&&method==='GET'){
    const after=Number(url.searchParams.get('after')??0),limit=Number(url.searchParams.get('limit')??100);
    if(!Number.isSafeInteger(after)||after<0||!Number.isInteger(limit)||limit<1||limit>100)return fail(400,'invalid_cursor','Invalid event cursor or page size.');
    const {results}=await prepare('SELECT '+eventColumns+' FROM shared_events WHERE room=? AND seq>? AND '+enabledDevice+' ORDER BY seq LIMIT ?',roomId,after,who.deviceId,roomId,limit+1).all();
    const events=results.slice(0,limit);
    return json({events,nextAfter:events.at(-1)?.seq??after,hasMore:results.length>limit});
  }
  if(resource==='events'&&!target&&method==='POST'){
    if(!validMessage(body))return fail(400,'invalid_event','A message and a valid request ID are required.');
    const eventId=crypto.randomUUID(),created=new Date().toISOString();
    const inserted=await prepare('INSERT OR IGNORE INTO shared_events(room,seq,id,request,participant,device,name,text,created) SELECT ?, (SELECT COALESCE(MAX(seq),0)+1 FROM shared_events WHERE room=?),?,?,?,?,?,?,? WHERE NOT '+hostExists+' AND '+enabledDevice,
      roomId,roomId,eventId,body.requestId,who.participantId,who.deviceId,who.name,body.text,created,roomId,who.deviceId,roomId).run();
    if(!inserted.meta.changes&&await prepare('SELECT 1 AS active WHERE '+hostExists,roomId).first())return hostRequired();
    const event=await prepare('SELECT '+eventColumns+' FROM shared_events WHERE room=? AND device=? AND request=? AND '+enabledDevice,roomId,who.deviceId,body.requestId,who.deviceId,roomId).first();
    if(!event)return fail(403,'forbidden','Device access was revoked.');
    if(event.text!==body.text)return fail(409,'request_conflict','Request ID already used for another message.');
    return json({event},event.eventId===eventId?201:200);
  }
  if(method==='DELETE'&&id(target)){
    if(resource==='participants'&&ownerOnly(who)&&target!==who.participantId){
      await prepare('UPDATE shared_people SET revoked=COALESCE(revoked,?) WHERE id=? AND room=? AND '+enabledDevice,Date.now(),target,roomId,who.deviceId,roomId).run();
      return json({ok:true});
    }
    if(resource==='devices'){
      await prepare('UPDATE shared_devices SET revoked=COALESCE(revoked,?) WHERE id=? AND participant IN (SELECT id FROM shared_people WHERE room=? AND (?=1 OR id=?)) AND '+enabledDevice,Date.now(),target,roomId,ownerOnly(who)?1:0,who.participantId,who.deviceId,roomId).run();
      return json({ok:true});
    }
    return fail(403,'forbidden','This device cannot revoke the requested access.');
  }
  return fail(404,'not_found','Unknown shared room route.');
}

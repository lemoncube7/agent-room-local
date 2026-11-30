import {readBody} from './handler.mjs';

const schema=[
  'CREATE TABLE IF NOT EXISTS shared_rooms(id TEXT PRIMARY KEY,name TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS shared_people(id TEXT PRIMARY KEY,room TEXT NOT NULL,name TEXT NOT NULL,role TEXT NOT NULL,revoked INTEGER)',
  'CREATE TABLE IF NOT EXISTS shared_devices(id TEXT PRIMARY KEY,participant TEXT NOT NULL,name TEXT NOT NULL,key_hash TEXT NOT NULL UNIQUE,revoked INTEGER)',
  'CREATE TABLE IF NOT EXISTS shared_invites(hash TEXT PRIMARY KEY,room TEXT NOT NULL,expires INTEGER NOT NULL,consumed_by TEXT)',
  'CREATE TABLE IF NOT EXISTS shared_events(room TEXT NOT NULL,seq INTEGER NOT NULL,id TEXT NOT NULL UNIQUE,request TEXT NOT NULL,participant TEXT NOT NULL,device TEXT NOT NULL,name TEXT NOT NULL,text TEXT NOT NULL,created TEXT NOT NULL,PRIMARY KEY(room,seq),UNIQUE(room,device,request))'
];
const initialized=new WeakMap();
function ensureSchema(db){
  if(!initialized.has(db)){
    initialized.set(db,db.batch(schema.map(sql=>db.prepare(sql))).catch(error=>{initialized.delete(db);throw error;}));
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

export async function handleSharedRoom(request,db,ownerAuthorized=false){
  const url=new URL(request.url);
  if(!url.pathname.startsWith('/api/shared/v1/'))return fail(404,'not_found','Unknown shared room route.');
  const parts=url.pathname.slice('/api/shared/v1/'.length).split('/');
  const [,roomId,resource,target]=parts;
  if(parts[0]!=='rooms'||parts.length>4||(parts.length>1&&!id(roomId))||(parts.length>3&&!id(target)))return fail(404,'not_found','Unknown shared room route.');
  const method=request.method;
  let body;
  if(method==='POST'){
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
    if(body.kind!=='message'||!id(body.requestId)||!text(body.text,8000))return fail(400,'invalid_event','A message and a valid request ID are required.');
    const eventId=crypto.randomUUID(),created=new Date().toISOString();
    await prepare('INSERT OR IGNORE INTO shared_events(room,seq,id,request,participant,device,name,text,created) SELECT ?, (SELECT COALESCE(MAX(seq),0)+1 FROM shared_events WHERE room=?),?,?,?,?,?,?,? WHERE '+enabledDevice,roomId,roomId,eventId,body.requestId,who.participantId,who.deviceId,who.name,body.text,created,who.deviceId,roomId).run();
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

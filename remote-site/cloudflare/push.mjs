import {encryptPushPayload} from './push-payload.mjs';

const encode=new TextEncoder();
const P256={name:'ECDSA',namedCurve:'P-256'};
const lifetime=30*24*60*60*1000;
const base64url=bytes=>btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const json=value=>Response.json(value,{headers:{'Cache-Control':'no-store'}});

function pushEndpoint(value){
  if(typeof value!=='string'||value.length>2048)return null;
  try{
    const url=new URL(value);
    if(url.protocol!=='https:'||url.port||url.username||url.password||url.hash)return null;
    if(!['fcm.googleapis.com','updates.push.services.mozilla.com','web.push.apple.com'].includes(url.hostname)&&!url.hostname.endsWith('.notify.windows.com'))return null;
    return url;
  }catch{return null;}
}

async function signingKey(db){
  const query='SELECT private_jwk,public_key FROM remote_push_key WHERE id=1';
  const existing=await db.prepare(query).first();
  if(existing)return existing;
  const pair=await crypto.subtle.generateKey(P256,true,['sign','verify']);
  const [privateKey,raw]=await Promise.all([crypto.subtle.exportKey('jwk',pair.privateKey),crypto.subtle.exportKey('raw',pair.publicKey)]);
  await db.prepare('INSERT OR IGNORE INTO remote_push_key(id,private_jwk,public_key) VALUES(1,?,?)')
    .bind(JSON.stringify(privateKey),base64url(raw)).run();
  return db.prepare(query).first();
}

export async function pushSettings(request,db,ownerHash,readBody){
  if(request.method==='GET')return json({publicKey:(await signingKey(db)).public_key});
  if(!['POST','DELETE'].includes(request.method))return new Response(null,{status:405});
  if(request.headers.get('origin')!==new URL(request.url).origin)return new Response(null,{status:403});
  let url,keys,test;
  try{
    const data=await readBody(request,4096);
    url=pushEndpoint(data.endpoint);
    keys=data.keys;
    test=data.test===true;
  }catch{}
  if(!url)return new Response(null,{status:400});
  if(request.method==='POST'&&test){
    return json(await sendReplyPush(db,ownerHash,new URL(request.url).origin,{
      name:'시험 알림',text:'Site에서 보낸 백그라운드 알림입니다.'
    },fetch,url.href));
  }
  if(request.method==='DELETE'){
    await db.prepare('DELETE FROM remote_push_subscriptions WHERE endpoint=? AND owner_hash=?').bind(url.href,ownerHash).run();
  }else{
    if(typeof keys?.p256dh!=='string'||typeof keys.auth!=='string'||!/^[A-Za-z0-9_-]{87}$/.test(keys.p256dh)||!/^[A-Za-z0-9_-]{22}$/.test(keys.auth))return new Response(null,{status:400});
    await db.batch([
      db.prepare('DELETE FROM remote_push_subscriptions WHERE expires_at<=? OR owner_hash<>?').bind(Date.now(),ownerHash),
      db.prepare('INSERT OR REPLACE INTO remote_push_subscriptions(endpoint,owner_hash,expires_at,p256dh,auth) VALUES(?,?,?,?,?)').bind(url.href,ownerHash,Date.now()+lifetime,keys.p256dh,keys.auth),
      db.prepare('DELETE FROM remote_push_subscriptions WHERE endpoint IN (SELECT endpoint FROM remote_push_subscriptions ORDER BY expires_at DESC, rowid DESC LIMIT -1 OFFSET 20)')
    ]);
  }
  return json({ok:true});
}

export function cleanPreview(text,maxLines=3){
  let s=String(text||'').split(/\n\s*\[첨부 파일\]/)[0];
  s=s.replace(/```[\s\S]*?(```|$)/g,' [코드] ')      // 코드 블록
    .replace(/^\s*\[\[[A-Z_]+(?::[^\]]*)?\]\]\s*$/gm,'') // 단독 줄 제어 태그
    .replace(/\[\[[A-Z_]+(?::[^\]]*)?\]\]/g,'')
    .replace(/!\[[^\]]*\]\([^)]*\)/g,'[이미지]').replace(/\[([^\]]+)\]\([^)]*\)/g,'$1') // 링크
    .replace(/`([^`]+)`/g,'$1').replace(/\*\*|__|~~/g,'')
    .replace(/^\s{0,3}#{1,6}\s+/gm,'')
    .replace(/^\s{0,3}(?:[-*+]|\d+\.)\s+/gm,'• ')
    .replace(/^\s{0,3}>\s?/gm,'')
    .replace(/^\s*\|?[-:| ]+\|?\s*$/gm,'').replace(/\|/g,' ');
  const lines=s.split(/\r?\n/).map(l=>l.replace(/[ \t]+/g,' ').trim()).filter(Boolean).slice(0,maxLines);
  return lines.join('\n')||'새 메시지';
}

export async function sendReplyPush(db,ownerHash,subject,event,send=fetch,onlyEndpoint=null){
  if(event?.kind==='job_done')event={...event,id:String(event.jobId??event.id??''),name:'협업 작업 완료',text:event.title||'요청하신 작업이 끝났어요.'};
  const {results}=await db.prepare('SELECT endpoint,p256dh,auth FROM remote_push_subscriptions WHERE owner_hash=? AND expires_at>? AND (? IS NULL OR endpoint=?)').bind(ownerHash,Date.now(),onlyEndpoint,onlyEndpoint).all();
  if(!results.length)return {accepted:0,failed:0};
  const {private_jwk,public_key}=await signingKey(db);
  const key=await crypto.subtle.importKey('jwk',JSON.parse(private_jwk),P256,false,['sign']);
  const tokens=new Map();
  async function token(audience){
    const header=base64url(encode.encode(JSON.stringify({typ:'JWT',alg:'ES256'})));
    const claims=base64url(encode.encode(JSON.stringify({aud:audience,exp:Math.floor(Date.now()/1000)+3600,sub:subject})));
    const body=header+'.'+claims;
    return body+'.'+base64url(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},key,encode.encode(body)));
  }
  const preview=Array.from(cleanPreview(event.text,event?.kind==='question'?4:3));
  let roomName='';
  if(event.room)try{roomName=(await db.prepare('SELECT name FROM remote_rooms WHERE id=?').bind(event.room).first())?.name||'';}catch{}
  const kind=event.kind&&event.id?event.kind:Number.isSafeInteger(event.seq)&&event.seq>0?'message':'';
  const item=kind&&event.id?{kind,id:String(event.id)}:kind==='message'?{kind:'message',id:String(event.seq)}:undefined;
  const tag=event.room&&item?.id&&['approval','question','important'].includes(item.kind)
    ?`agent-room-${item.kind}-${event.room}-${item.id}`
    :'agent-room-'+(event.room||'reply');
  const actions=item?.kind==='approval'
    ?[{action:'approve_once',title:'이번만 허용'},{action:'deny',title:'거부'}]
    :(event.room&&['message','question'].includes(item?.kind)
      ?[{action:'reply',type:'text',title:'바로 회신',placeholder:'답변을 입력하세요…'}]
      :undefined);
  // 제목은 "보낸 사람 · 방", 본문은 태그·마크다운을 걷어 낸 미리보기. 앱 이름은 Android가 머리줄에 따로 붙인다.
  const maxBody=item?.kind==='question'?220:140;
  const payload=JSON.stringify({title:event.name+(roomName?' · '+roomName:''),body:preview.length>maxBody?preview.slice(0,maxBody).join('')+'…':preview.join(''),room:event.room||'',tag,item,...(actions?{actions}:{})});
  const topic=event.room&&(event.id||event.seq)
    ?base64url(new Uint8Array(await crypto.subtle.digest('SHA-256',encode.encode(JSON.stringify([event.room,event.kind||'message',event.id||event.seq]))))).slice(0,32)
    :'agent-room-reply';
  const outcomes=await Promise.allSettled(results.map(async ({endpoint,p256dh,auth})=>{
    const url=pushEndpoint(endpoint);
    if(!url)return;
    if(!tokens.has(url.origin))tokens.set(url.origin,token(url.origin));
    const body=p256dh&&auth?await encryptPushPayload(payload,p256dh,auth):undefined;
    const urgency=['approval','question','important'].includes(item?.kind)?'high':'normal';
    const response=await send(url,{method:'POST',body,redirect:'manual',signal:AbortSignal.timeout(8000),headers:{
      Authorization:'vapid t='+await tokens.get(url.origin)+', k='+public_key,
      TTL:'300',Urgency:urgency,Topic:topic,...(body?{'Content-Encoding':'aes128gcm','Content-Type':'application/octet-stream'}:{})
    }});
    if(response.status===404||response.status===410){
      await db.prepare('DELETE FROM remote_push_subscriptions WHERE endpoint=? AND owner_hash=?').bind(endpoint,ownerHash).run();
    }else if(!response.ok){
      console.warn('Agent Room push service returned HTTP '+response.status);
    }
    return response.ok;
  }));
  // 예외로 끝난 발송은 예전엔 아무 로그 없이 실패 처리돼 원인을 못 봤다.
  for(const result of outcomes)if(result.status==='rejected')console.warn('Agent Room push send failed: '+String(result.reason?.message||result.reason).slice(0,200));
  const accepted=outcomes.filter(result=>result.status==='fulfilled'&&result.value===true).length;
  return {accepted,failed:outcomes.length-accepted};
}

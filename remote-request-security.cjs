'use strict';

const {timingSafeEqual}=require('node:crypto');

const LOOPBACK_ADDRESSES=new Set(['127.0.0.1','::1','::ffff:127.0.0.1']);
const PROXY_HEADER_NAMES=['x-forwarded-for','x-forwarded-host','x-forwarded-proto','forwarded','cf-connecting-ip','cf-ray'];

function sameSecret(value,secret){
  if(!secret)return false;
  const a=Buffer.from(String(value||'')),b=Buffer.from(String(secret));
  return a.length===b.length&&timingSafeEqual(a,b);
}

function cookieValue(req,name){
  const part=String(req.headers?.cookie||'').split(/;\s*/).find(value=>value.startsWith(name+'='));
  return part?part.slice(name.length+1):'';
}

/** Classify local UI requests using the peer address and an exact loopback Host.
 * A caller-supplied Host or a direct-link cookie must never make a LAN peer local.
 */
function classifyHttpRequest(req,cfg,port,browserKey,directModeEnabled){
  const localHost='127.0.0.1:'+port;
  const reqHost=String(req.headers?.host||'');
  const remoteAddr=String(req.socket?.remoteAddress||'');
  const hasProxy=PROXY_HEADER_NAMES.some(name=>req.headers?.[name]!==undefined);
  const isLoopback=LOOPBACK_ADDRESSES.has(remoteAddr);
  const isLocalOrigin=isLoopback&&!hasProxy&&reqHost===localHost;
  const hasLocalCookie=isLocalOrigin&&sameSecret(cookieValue(req,'agent_room'),browserKey);
  const directEnabled=Boolean(directModeEnabled(cfg));
  const hasDirectCookie=directEnabled&&Boolean(cfg?.directKey)&&sameSecret(cookieValue(req,'agent_room_direct'),cfg.directKey);
  return {localHost,reqHost,isLocalOrigin,hasLocalCookie,hasDirectCookie,isLocalSession:hasLocalCookie};
}

module.exports={classifyHttpRequest};

'use strict';

const assert=require('node:assert/strict');
const {classifyHttpRequest}=require('./remote-request-security.cjs');

const browserKey='local-browser-secret';
const directKey='direct-link-secret';
const cfg={directKey};
const directModeEnabled=value=>Boolean(value.directKey);
const req=(remoteAddress,headers={})=>({socket:{remoteAddress},headers});

// A LAN peer cannot gain local privileges by copying the loopback Host and a valid direct-link cookie.
const spoofed=classifyHttpRequest(req('192.168.1.25',{
  host:'127.0.0.1:4317',
  cookie:'agent_room_direct='+directKey+'; agent_room='+browserKey
}),cfg,4317,browserKey,directModeEnabled);
assert.equal(spoofed.isLocalOrigin,false);
assert.equal(spoofed.hasLocalCookie,false);
assert.equal(spoofed.hasDirectCookie,true);
assert.equal(spoofed.isLocalSession,false);

// Reverse proxies are never treated as local, even when they connect over loopback and forward a local Host.
const proxied=classifyHttpRequest(req('127.0.0.1',{
  host:'127.0.0.1:4317',
  'x-forwarded-for':'192.168.1.25',
  cookie:'agent_room='+browserKey
}),cfg,4317,browserKey,directModeEnabled);
assert.equal(proxied.isLocalOrigin,false);
assert.equal(proxied.hasLocalCookie,false);
assert.equal(proxied.isLocalSession,false);

// A real loopback browser with the local cookie remains a local session.
const local=classifyHttpRequest(req('::1',{
  host:'127.0.0.1:4317',
  cookie:'agent_room='+browserKey
}),cfg,4317,browserKey,directModeEnabled);
assert.equal(local.isLocalOrigin,true);
assert.equal(local.hasLocalCookie,true);
assert.equal(local.isLocalSession,true);

// A direct cookie grants direct access only; it is not a local-session credential.
const directLoopback=classifyHttpRequest(req('127.0.0.1',{
  host:'127.0.0.1:4317',
  cookie:'agent_room_direct='+directKey
}),cfg,4317,browserKey,directModeEnabled);
assert.equal(directLoopback.hasDirectCookie,true);
assert.equal(directLoopback.hasLocalCookie,false);
assert.equal(directLoopback.isLocalSession,false);

console.log('REMOTE_REQUEST_SECURITY_OK');

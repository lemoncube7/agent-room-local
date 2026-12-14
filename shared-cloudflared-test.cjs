'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');

const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {ensureSharedCloudflared}=require('./shared-cloudflared.cjs');

const bytes=Buffer.from('fixture only; no executable is run');
const digest=createHash('sha256').update(bytes).digest('hex');
const name='cloudflared-windows-amd64.exe';
const url='https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/'+name;
const api='https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
const cdn='https://release-assets.githubusercontent.com/path?sig=example';

function fixture({content=bytes,location=cdn,publish=digest,assetDigest=digest}={}){
  const calls=[];
  return {calls,fetchImpl:async (target,options)=>{
    calls.push(target);
    if(target===api){
      assert.equal(options.redirect,'error');
      return Response.json({tag_name:'2026.11.2',draft:false,prerelease:false,
        body:publish?name+': '+publish:'',
        assets:[{name,state:'uploaded',size:bytes.length,browser_download_url:url,
          digest:assetDigest?'sha256:'+assetDigest:null}]});
    }
    assert.equal(options.redirect,'manual');
    if(target===url)return new Response(null,{status:302,headers:{location}});
    assert.equal(target,cdn);
    return new Response(content);
  }};
}

async function main(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'agent-room-cloudflared-test-'));
  const check=(name,mock,arch='x64')=>ensureSharedCloudflared(path.join(root,name),
    {platform:'win32',arch,fetchImpl:mock.fetchImpl});
  try{
    const valid=fixture();
    const first=check('valid',valid);
    assert.equal(first,check('valid',valid),'concurrent installs share the same download');
    const file=await first;
    assert.equal(path.isAbsolute(file),true);
    assert.deepEqual(await fs.readFile(file),bytes);
    assert.deepEqual(valid.calls,[api,url,cdn]);
    assert.equal(await check('valid',{fetchImpl(){throw Error('cache verification should not fetch');}}),file);

    const corrupt=fixture({content:Buffer.alloc(bytes.length,'x')});
    assert.equal(await check('corrupt',corrupt),null);
    assert.deepEqual(await fs.readdir(path.join(root,'corrupt','shared-tunnel')),[]);
    const wrongRedirect=fixture({location:'https://release-assets.githubusercontent.com.example.invalid/file'});
    assert.equal(await check('redirect',wrongRedirect),null);
    assert.deepEqual(wrongRedirect.calls,[api,url]);
    const conflict=fixture({publish:'0'.repeat(64)});
    assert.equal(await check('conflict',conflict),null);
    assert.deepEqual(conflict.calls,[api]);
    const unknown=fixture({publish:null,assetDigest:null});
    assert.equal(await check('unknown',unknown),null);
    assert.deepEqual(unknown.calls,[api]);
    const notesOnly=fixture({assetDigest:null});
    assert.equal(path.isAbsolute(await check('notes',notesOnly)),true);
    const arm=fixture();
    assert.equal(await check('arm',arm,'arm64'),null);
    assert.deepEqual(arm.calls,[api]);
    console.log('Passed: official download and verified cache, checksum mismatch, untrusted redirect, missing and inconsistent hashes, absent native ARM64 build.');
  }finally{
    removeTempRoot(root);
  }
}

main().catch(error=>{console.error(error);process.exitCode=1;});

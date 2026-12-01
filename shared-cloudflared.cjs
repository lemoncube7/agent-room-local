'use strict';

const {createHash,randomUUID}=require('node:crypto');
const {createReadStream,createWriteStream}=require('node:fs');
const fs=require('node:fs/promises');
const path=require('node:path');
const {Readable,Transform}=require('node:stream');
const {pipeline}=require('node:stream/promises');

const releaseUrl='https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
const githubOrigin='https://github.com';
const cdnOrigins=new Set(['https://release-assets.githubusercontent.com','https://objects.githubusercontent.com']);
const hex256=/^[a-f0-9]{64}$/;
const maxBinary=128*1024*1024;
const installations=new Map();

async function readLimited(response,limit){
  const chunks=[];
  let size=0;
  if(!response.body)throw Error('Empty response');
  for await(const chunk of response.body){
    size+=chunk.byteLength;
    if(size>limit)throw Error('Response exceeds the size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function assetFor(fetchImpl,arch){
  const release=await fetchImpl(releaseUrl,{
    redirect:'error',
    signal:AbortSignal.timeout(10000),
    headers:{Accept:'application/vnd.github+json','User-Agent':'Agent Room'}
  });
  if(!release.ok)return null;
  const data=JSON.parse(await readLimited(release,1024*1024));
  if(data.draft||data.prerelease||typeof data.tag_name!=='string'||!/^\d{4}\.\d+\.\d+$/.test(data.tag_name))return null;
  const name='cloudflared-windows-'+arch+'.exe';
  const download=githubOrigin+'/cloudflare/cloudflared/releases/download/'+data.tag_name+'/'+name;
  const asset=data.assets?.find(item=>item.name===name&&item.state==='uploaded'&&item.browser_download_url===download);
  if(!asset||!Number.isSafeInteger(asset.size)||asset.size<1||asset.size>maxBinary)return null;
  const digest=/^sha256:([a-fA-F0-9]{64})$/.exec(asset.digest||'')?.[1]?.toLowerCase();
  const note=String(data.body||'').split(/\r?\n/).map(line=>line.trim())
    .find(line=>line.startsWith(name+':'))?.slice(name.length+1).trim().toLowerCase();
  const published=note&&hex256.test(note)?note:null;
  if(digest&&published&&digest!==published)return null;
  const sha256=digest||published;
  return sha256?{download,sha256,size:asset.size}:null;
}

async function downloadAsset(fetchImpl,download,signal){
  let target=new URL(download);
  for(let redirects=0;redirects<4;redirects++){
    const response=await fetchImpl(target.href,{redirect:'manual',signal});
    if(response.ok)return response;
    await response.body?.cancel();
    if(![301,302,303,307,308].includes(response.status))throw Error('Asset download failed');
    const location=response.headers.get('location');
    if(!location)throw Error('Asset redirect is missing');
    target=new URL(location,target);
    if(!cdnOrigins.has(target.origin)||target.username||target.password||target.hash)
      throw Error('Asset redirect left the official GitHub CDN');
  }
  throw Error('Too many asset redirects');
}

async function verifies(file,sha256,size){
  try{
    const stat=await fs.lstat(file);
    if(!stat.isFile()||stat.size!==size)return false;
    const hash=createHash('sha256');
    for await(const bytes of createReadStream(file))hash.update(bytes);
    return hash.digest('hex')===sha256;
  }catch{return false;}
}

async function prepare(local,arch,fetchImpl){
  const install=path.join(local,'shared-tunnel');
  const receiptFile=path.join(install,arch+'.json');
  const binary=sha256=>path.join(install,'cloudflared-'+arch+'-'+sha256+'.exe');
  try{
    const receipt=JSON.parse(await fs.readFile(receiptFile,'utf8'));
    if(hex256.test(receipt.sha256)&&Number.isSafeInteger(receipt.size)&&receipt.size>0&&receipt.size<=maxBinary&&
      await verifies(binary(receipt.sha256),receipt.sha256,receipt.size))return binary(receipt.sha256);
  }catch{}

  const asset=await assetFor(fetchImpl,arch);
  if(!asset)return null;
  const destination=binary(asset.sha256);
  const nonce='.'+randomUUID()+'.tmp';
  const temp=destination+nonce;
  const receiptTemp=receiptFile+nonce;
  await fs.mkdir(install,{recursive:true});
  try{
    if(!await verifies(destination,asset.sha256,asset.size)){
      const signal=AbortSignal.timeout(120000);
      const response=await downloadAsset(fetchImpl,asset.download,signal);
      if(!response.body)return null;
      let bytes=0;
      const hash=createHash('sha256');
      const verify=new Transform({transform(chunk,_encoding,callback){
        bytes+=chunk.length;
        if(bytes>asset.size)return callback(Error('Asset exceeds its published size'));
        hash.update(chunk);
        callback(null,chunk);
      }});
      await pipeline(Readable.fromWeb(response.body),verify,createWriteStream(temp,{flags:'wx',mode:0o700}),{signal});
      if(bytes!==asset.size||hash.digest('hex')!==asset.sha256)return null;
      await fs.rename(temp,destination);
    }
    await fs.writeFile(receiptTemp,JSON.stringify({sha256:asset.sha256,size:asset.size}),{flag:'wx',mode:0o600});
    await fs.rename(receiptTemp,receiptFile);
    return destination;
  }finally{
    await Promise.all([fs.rm(temp,{force:true}).catch(()=>{}),fs.rm(receiptTemp,{force:true}).catch(()=>{})]);
  }
}

function ensureSharedCloudflared(local,{fetchImpl=fetch,platform=process.platform,arch=process.arch}={}){
  const assetArch={x64:'amd64',arm64:'arm64'}[arch];
  if(platform!=='win32'||!assetArch)return Promise.resolve(null);
  const root=path.resolve(local);
  const key=path.join(root,assetArch);
  if(installations.has(key))return installations.get(key);
  const job=prepare(root,assetArch,fetchImpl).catch(()=>null).finally(()=>installations.delete(key));
  installations.set(key,job);
  return job;
}

module.exports={ensureSharedCloudflared};

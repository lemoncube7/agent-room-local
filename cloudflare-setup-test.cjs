'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {DatabaseSync}=require('node:sqlite');
const {timingSafeEqual}=require('node:crypto');
if(typeof crypto?.subtle?.timingSafeEqual!=='function')crypto.subtle.timingSafeEqual=(a,b)=>timingSafeEqual(new Uint8Array(a),new Uint8Array(b));
const {createSetup}=require('./cloudflare-setup.cjs');
const {pathToFileURL}=require('node:url');
async function main(){
 const local=fs.mkdtempSync(path.join(os.tmpdir(),'ar-cf-test-'));
 const db=new DatabaseSync(':memory:');
 const candidates=[];let sub='',login=false,creates=0,uploads=0,apply=0,worker,env,interrupt=true;
 const success=result=>Response.json({success:true,result});
 const cli=async args=>{if(args[0]==='login'){login=true;return '';}if(!login)throw Error();return JSON.stringify({token:'test-oauth'});};
 async function fetcher(u,opts){
  const url=new URL(u),p=url.pathname;
  if(url.hostname.endsWith('.workers.dev'))return worker.fetch(new Request(u,opts),env);
  assert.equal(opts.headers.Authorization,'Bearer test-oauth');
  if(p.endsWith('/accounts'))return success([{id:'a',name:'First'},{id:'b',name:'Second'}]);
  assert.ok(p.includes('/accounts/b/'));
  if(p.endsWith('/workers/subdomain')){
   if(opts.method==='PUT'){
    const name=JSON.parse(opts.body).subdomain;
    assert.match(name,/^agent-room-[a-f0-9]{12}$/);
    candidates.push(name);
    if(candidates.length===1)return Response.json({success:false,errors:[{message:'subdomain is already taken'}]},{status:400});
    assert.notEqual(name,candidates[0]);sub=name;
   }
   return sub?success({subdomain:sub}):Response.json({success:false},{status:404});
  }
  if(p.endsWith('/d1/database')){
   if(opts.method==='POST'){creates++;return success({uuid:'test-db'});}
   return success([]);
  }
  if(p.endsWith('/query')){
   const stmt=db.prepare(JSON.parse(opts.body).sql);
   return success([{success:true,results:stmt.all()}]);
  }
  if(p.endsWith('/subdomain'))return success({enabled:true});
  if(opts.method==='PUT'){
   if(interrupt){interrupt=false;return Response.json({success:false},{status:503});}
   uploads++;
   const data=opts.body,meta=JSON.parse(await data.get('metadata').text());
   env=Object.fromEntries(meta.bindings.map(b=>[b.name,b.text]));
   env.DB={prepare:q=>({first:async()=>db.prepare(q).get()})};
   const script=(await data.get('worker.mjs').text()).replace("import pageHtml from './page.html';",'const pageHtml='+JSON.stringify(await data.get('page.html').text())+';');
   fs.writeFileSync(path.join(local,'handler.mjs'),await data.get('handler.mjs').text());
   for(const [name,part] of data.entries())if(name.endsWith('.mjs')&&name!=='worker.mjs'&&name!=='handler.mjs')fs.writeFileSync(path.join(local,name),await part.text());
   fs.writeFileSync(path.join(local,'worker.mjs'),script);
   worker=(await import(pathToFileURL(path.join(local,'worker.mjs')).href)).default;
   return success({});
  }
  throw Error('Unexpected API call: '+p);
 }
 const setup=createSetup({root:__dirname,local,cli,fetcher,connect(site,key){assert.equal(key,env.REMOTE_DEVICE_KEY);apply++;}});
 async function wait(){for(let i=0;i<200&&setup.status().phase==='working';i++)await new Promise(r=>setTimeout(r,5));return setup.status();}
 try{
  // 로그인이 안 돼 있으면 브라우저(cli login)를 바로 열지 않고 안내(login 단계)에서 멈춘다. 사용자가 누르면(login) 그때 열고 이어서 진행한다.
  setup.start();
  const gate=await wait();
  assert.equal(gate.phase,'login');assert.equal(login,false,'로그인 창을 바로 열면 안 된다');
  assert.match(gate.message,/Allow/);assert.match(gate.message,/무료/);
  setup.start();assert.equal((await wait()).phase,'login');assert.equal(login,false,'다시 시작해도 사용자가 누르기 전에는 열지 않는다');
  setup.login();assert.equal((await wait()).phase,'account');assert.equal(login,true,'버튼을 누른 뒤에는 로그인 창을 연다');
  setup.start('b');setup.start('b');assert.equal((await wait()).phase,'error');assert.equal(apply,0);
  setup.start();const state=await wait();assert.equal(state.phase,'done',state.message);
  assert.equal(candidates.length,2);assert.deepEqual([creates,uploads,apply],[1,1,1]);
  const link=new URL(setup.link());assert.equal(link.hash.slice(1),env.REMOTE_ACCESS_PASSWORD);
  const landing=await worker.fetch(new Request(link.origin+link.pathname),env);
  assert.equal(landing.status,200);assert.ok((await landing.text()).includes('replaceState'));
  const signed=await worker.fetch(new Request(link.origin+'/_login',{method:'POST',body:new URLSearchParams({password:link.hash.slice(1)})}),env);
  assert.equal(signed.status,302);assert.ok(signed.headers.has('Set-Cookie'));
  assert.equal((await worker.fetch(new Request(link.origin+'/api/room/setup-check'),env)).status,403);
  // 한 번 허용한 로그인은 한 번만 쓰인다: 토큰이 다시 사라지면 또 안내에서 멈춘다.
  {
   const calls=[];let tokenOk=false;
   const gated=createSetup({root:__dirname,local:fs.mkdtempSync(path.join(os.tmpdir(),'ar-cf-gate-')),connect(){},
    cli:async args=>{calls.push(args[0]);if(args[0]==='login'){tokenOk=true;return '';}if(!tokenOk)throw Error();return JSON.stringify({token:'t'});},
    fetcher:async()=>success([])});
   const waitGate=async()=>{for(let i=0;i<200&&gated.status().phase==='working';i++)await new Promise(r=>setTimeout(r,5));return gated.status();};
   gated.start();assert.equal((await waitGate()).phase,'login');assert.ok(!calls.includes('login'));
   gated.login();const afterLogin=await waitGate();
   assert.ok(calls.includes('login'),'login 호출 뒤에는 cli login이 불린다');
   assert.equal(afterLogin.phase,'error');assert.match(afterLogin.message,/Cloudflare 계정/,'로그인 뒤 나머지 단계가 이어진다');
   tokenOk=false;gated.start();assert.equal((await waitGate()).phase,'login','허용은 한 번만 쓰인다');
   assert.equal(calls.filter(c=>c==='login').length,1);
  }
  console.log('Passed: login gate (no automatic browser), login, account choice, subdomain, D1, retry without duplicate resources, Worker bindings, authenticated health check and phone sign-in.');
 }finally{db.close();fs.rmSync(local,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});

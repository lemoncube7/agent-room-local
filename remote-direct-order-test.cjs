const fs=require('fs');const s=fs.readFileSync(process.argv[2]||require('path').join(__dirname,'remote-site','page.html'),'utf8');
const body=s.slice(s.indexOf('let lastDirectState'),s.indexOf("window.addEventListener('online'"));
const decl=s.match(/let directAlive=[^\n]*/)[0];
const log=[];let pcUp=false;let refreshes=0;
const ctx=`let autoIdx=0;const directResponses=new WeakSet();${decl}
const allDirectCandidates=()=>[new URL('https://pc.trycloudflare.com/?key=k')];
const netLog=()=>{};const adoptAutoLinks=()=>{};const document={hidden:false};
const refresh=()=>{env.refreshes++;};
${body}
return {roomRequest,probe:probeDirectInBackground,get alive(){return directAlive},directResponses};`;
const env={refreshes:0};
globalThis.fetch=async(url,opt)=>{const u=String(url);log.push(u.includes('trycloudflare')?'direct':'site');
 if(u.includes('trycloudflare')){if(!pcUp)throw new TypeError('fail');return new Response('{}',{status:200});}
 return new Response(JSON.stringify({snapshot:{}}),{status:200});};
const api=new Function('env',ctx)(env);
(async()=>{
 const assert=require('assert');
 let t=Date.now();let r=await api.roomRequest('?room=a');
 assert.ok(!api.directResponses.has(r));assert.equal(log[0],'site','site must be first');
 assert.ok(Date.now()-t<1000,'no waiting on direct');
 await new Promise(r=>setTimeout(r,50));assert.ok(log.includes('direct'),'background probe ran');assert.equal(api.alive,false);
 pcUp=true; await new Promise(r=>setTimeout(r,1700)); // backoff 1.5s then retry
 assert.equal(api.alive,true,'probe succeeded later');assert.ok(env.refreshes>=1,'refresh triggered on success');
 log.length=0;r=await api.roomRequest('?room=a');assert.ok(api.directResponses.has(r));assert.deepEqual(log,['direct']);
 pcUp=false;log.length=0;r=await api.roomRequest('?room=a');assert.ok(!api.directResponses.has(r));assert.deepEqual(log.slice(0,2),['direct','site']);assert.equal(api.alive,false);
 console.log('Passed: site-first, background direct probe, switch to direct, fall back to site on failure');
 process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});

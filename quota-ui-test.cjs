'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
for(const file of ['index.html','remote-site/page.html']){
 const html=fs.readFileSync(file,'utf8');
 for(const match of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g))new vm.Script(match[1],{filename:file});
 const line=html.split('\n').find(x=>x.includes("dot.className='act-dot'+"));
 assert.ok(line,file+' activity dot');
 // The rendered expression is executed with a DOM-shaped dot, preserving the actual UI decision.
 function dotFor(m){return new Function('m','pendingApproval','pa','appWorking','const dot={};'+line+';return dot.className;')(m,false,false,false);}
 assert.equal(dotFor({cliError:{code:'usage_limit'},state:'start_failed'}),'act-dot limit',file);
 assert.equal(dotFor({cliError:{code:'auth_expired'},state:'approved'}),'act-dot error',file);
 assert.equal(dotFor({busy:true,cliError:{code:'usage_limit'}}),'act-dot busy',file);
 assert.ok(html.includes("m.cliError?.code==='usage_limit'?'한도 대기 · '"),file+' limit label');
 if(file.startsWith('remote'))assert.ok(html.includes("m.cliError?.code!=='usage_limit'&&(m.state==='start_failed'"),file+' no retry for quota');
}
console.log('Passed: PC and remote quota, real error and busy state classification.');

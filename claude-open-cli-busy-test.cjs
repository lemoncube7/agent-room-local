'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'hub.cjs'),'utf8');
const start=source.indexOf('        const target=one("SELECT c.provider FROM cli_sessions c JOIN members m ON m.id=c.member');
const end=source.indexOf('        // A turn running in the resident host',start);
assert(start>=0&&end>start,'open_cli busy-session guard exists');
const code='{'+source.slice(start,end)+'}';
function check(provider,busy){return ()=>vm.runInNewContext(code,{one:()=>provider?{provider}:null,args:{participant:'p',room:'r'},cliBusy:new Set(busy?['p']:[])});}
assert.throws(check('claude',true),/CLI/);
assert.doesNotThrow(check('claude',false));
assert.doesNotThrow(check('codex',true));
assert.doesNotThrow(check(null,true));
console.log('Passed: opening an active Claude session is blocked; idle Claude and other providers are unchanged.');

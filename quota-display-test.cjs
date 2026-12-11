'use strict';
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const source=fs.readFileSync(require('node:path').join(__dirname,'hub.cjs'),'utf8');
const start=source.indexOf('const observedQuotaLimits=new Map();'),end=source.indexOf('const updaterLaunchCommand=',start);
assert(start>=0&&end>start);
const actualReset=Date.now()+2*60*60*1000;
const data={codex:{provider:'codex',windows:{five_hour:{utilization:.8,resetsAt:actualReset}}}};
const {parseQuotaResetAt,agentQuotaSummary}=require('./limits.cjs');
const context=vm.createContext({readLimitsFrom:()=>structuredClone(data),parseQuotaResetAt,formatLimitsContextFrom:()=>'',readServiceStatusFrom:()=>null,local:'',usageCooldownMs:15*60*1000});
vm.runInContext(source.slice(start,end),context);
vm.runInContext("recordQuotaLimit('codex',null,{})",context);
const w=vm.runInContext("readLimits().codex.windows.five_hour",context);
assert.equal(w.resets_at,actualReset,'retry cooldown must not masquerade as the provider reset');
assert(w.retry_at<actualReset&&w.retry_at>Date.now());
delete data.codex.windows.five_hour.resetsAt;
const unknown=vm.runInContext("readLimits().codex.windows.five_hour",context);
assert.equal(unknown.resets_at,null,'unknown reset must stay unknown');
assert(unknown.retry_at>Date.now());
data.codex.windows.five_hour.resetsAt=Date.now()-1000;
const stale=vm.runInContext("readLimits().codex.windows.five_hour",context);
assert.equal(stale.resets_at,null);assert.equal(stale.resetsAt,null,'expired source value must not imply quota reset');
console.log('Passed: estimated retry does not replace a provider reset time or invent one.');
const seconds=Math.floor(actualReset/1000);
assert.equal(parseQuotaResetAt(String(seconds)),seconds*1000);
assert.equal(parseQuotaResetAt(String(seconds*1000)),seconds*1000);
assert.equal(parseQuotaResetAt(new Date(seconds*1000).toISOString()),seconds*1000);
vm.runInContext(`recordQuotaLimit('claude','opus',{quotaResetAt:'${seconds}'}); recordQuotaLimit('agy','claude-sonnet',{})`,context);
const limits=vm.runInContext('readLimits()',context);
assert.equal(limits.claude.windows.five_hour.resets_at,seconds*1000);
for(const model of ['opus','sonnet','haiku'])assert.equal(agentQuotaSummary('claude',model,limits).minRemainingPct,0);
assert.equal(agentQuotaSummary('agy','claude-sonnet',limits).minRemainingPct,0);
assert.equal(agentQuotaSummary('agy','gemini',limits),null);
console.log('Passed: timestamp normalization and shared quota pool isolation.');

const paused=[];
const dispatchContext=vm.createContext({
  draining:false,updatePending:false,
  cliBusy:new Set(),
  all:()=>[{member:'other-claude',room:'room',seq:1,request:'user-message',priority:1}],
  hasActiveWatcher:()=>false,
  quotaExhausted:()=>agentQuotaSummary('claude','haiku',limits).minRemainingPct===0,
  markQuotaPaused:(member,room)=>paused.push({member,room}),
  cliTurn:()=>assert.fail('A second Claude must not start while its shared quota is blocked.')
});
const dispatch=source.slice(source.indexOf('function dispatchQueuedTurns(){'),source.indexOf('function drainOutbox(){'));
vm.runInContext(dispatch+'\ndispatchQueuedTurns();',dispatchContext);
assert.deepEqual(paused,[{member:'other-claude',room:'room'}]);
console.log('Passed: queued Claude peer is paused before the periodic quota refresh.');

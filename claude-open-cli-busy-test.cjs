'use strict';
// CLI 열기: 작업 중인 Claude 세션은 그냥 열지 않고(대화가 갈라짐), 사용자가 확인하면(force) 작업을 멈추고 연다 (seq 7206).
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'hub.cjs'),'utf8');
const start=source.indexOf('        const target=one("SELECT c.provider FROM cli_sessions c JOIN members m ON m.id=c.member');
const end=source.indexOf('        // A turn running in the resident host',start);
assert(start>=0&&end>start,'open_cli busy-session guard exists');
const code='(async()=>{'+source.slice(start,end)+'})()';
async function run(provider,busy,force){
  const stopped=new Set(),invalidated=[];
  await vm.runInNewContext(code,{one:()=>provider?{provider}:null,args:{participant:'p',room:'r',...(force?{force:true}:{})},cliBusy:new Set(busy?['p']:[]),
    stoppedForCli:stopped,invalidateAgentHost:id=>invalidated.push(id),setTimeout:(fn)=>fn(),Promise});
  return {stopped,invalidated};
}
(async()=>{
  await assert.rejects(run('claude',true,false),/CLI/,'busy Claude without confirmation is still blocked');
  const forced=await run('claude',true,true);
  assert.deepEqual([...forced.stopped],['p'],'confirmed open marks the turn as stopped by the user');
  assert.deepEqual(forced.invalidated,['p'],'confirmed open stops the running turn first');
  assert.deepEqual((await run('claude',false,false)).invalidated,[],'idle Claude opens without stopping anything');
  await run('codex',true,false);
  await run(null,true,false);
  assert.match(source,/if\(stoppedForCli\.delete\(participant\)\)\{/,'a turn stopped for the CLI ends quietly instead of retrying');
  const ui=fs.readFileSync(require('node:path').join(__dirname,'index.html'),'utf8');
  assert.match(ui,/function openAgentCli\(m\)\{[\s\S]{0,400}confirm\([\s\S]{0,300}force:true/,'the screen asks before stopping a busy agent');
  console.log('Passed: busy Claude CLI open asks first, then stops the turn and opens; idle and other providers unchanged.');
})().catch(error=>{console.error(error);process.exitCode=1;});

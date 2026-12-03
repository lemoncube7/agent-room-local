// 순위 판정 이어 쓰기(runWarmJudge)의 리셋 조건을 모의 호스트로 검증한다.
// 실행: node judge-reuse-test.cjs  (실제 Codex·Claude를 부르지 않는다)
const assert=require('node:assert/strict');
const m=require('./managed-codex.cjs');

let hostsCreated=[];
function makeHost(provider,onClosed){
  const host={
    provider,alive:true,busy:false,threadId:null,turnsOnThread:0,lastInputTokens:0,turnsCompleted:0,
    calls:[],nextInput:1000,
    async runTurn(prompt,opts={}){
      const hadThread=Boolean(host.threadId);
      host.calls.push({prompt,reuse:Boolean(opts.reuse)});
      if(!(opts.reuse&&hadThread)){host.threadId='t'+hostsCreated.length+'-'+host.calls.length;host.turnsOnThread=0;}
      host.turnsOnThread++;host.turnsCompleted++;
      host.lastInputTokens=host.nextInput;
      return {id:host.threadId,reply:'{"ranks":[]}',usage:{turns:1,inputTokens:host.nextInput,cachedInputTokens:0,outputTokens:10,costUsd:0}};
    },
    close(){host.alive=false;onClosed?.();}
  };
  return host;
}
m._setJudgeHostFactory(({provider,onClosed})=>{const h=makeHost(provider,onClosed);hostsCreated.push(h);return h;});

const project=process.cwd();
const judge=(room,opts={},provider='codex')=>m.runWarmJudge(room,project,'FULL PROMPT',provider,'model','low',{deltaPrompt:'DELTA PROMPT',rulesKey:'rk',...opts});
const modes=async(room,count,opts)=>{const out=[];for(let i=0;i<count;i++)out.push((await judge(room,opts)).mode);return out;};

(async()=>{
  // 1) 첫 판정은 전체, 이후는 이어 쓰기. 보낸 입력도 그에 맞아야 한다.
  hostsCreated=[];
  assert.deepEqual(await modes('r1',3),['full','delta','delta']);
  assert.deepEqual(hostsCreated[0].calls.map(c=>c.prompt),['FULL PROMPT','DELTA PROMPT','DELTA PROMPT']);
  assert.deepEqual(hostsCreated[0].calls.map(c=>c.reuse),[false,true,true]);

  // 2) 30턴을 채우면 새 대화(전체 입력)로 리셋한다: 전체 1 + delta 29 = 30턴, 31번째는 전체.
  m.closeAllWarm();hostsCreated=[];
  const thirty=await modes('r30',31);
  assert.equal(thirty[0],'full');
  assert.ok(thirty.slice(1,30).every(mode=>mode==='delta'),'2~30번째는 이어 쓰기');
  assert.equal(thirty[30],'full','30턴을 넘기면 전체 입력으로 리셋');
  assert.equal(hostsCreated.length,1,'codex는 호스트는 유지하고 스레드만 새로 연다');
  assert.equal(hostsCreated[0].calls[30].reuse,false);

  // 3) 입력이 40k 토큰을 넘으면 다음 판정은 전체 입력으로 리셋한다.
  m.closeAllWarm();hostsCreated=[];
  assert.equal((await judge('r40')).mode,'full');
  hostsCreated[0].nextInput=41000;
  assert.equal((await judge('r40')).mode,'delta','한 번은 이어 쓴 뒤 입력 크기가 기록된다');
  hostsCreated[0].nextInput=1000; // 리셋된 새 대화의 입력은 작다
  assert.equal((await judge('r40')).mode,'full','40k 초과 다음 판정은 리셋');
  assert.equal((await judge('r40')).mode,'delta','리셋 뒤에는 다시 이어 쓴다');

  // 4) 마지막 판정 뒤 기준 시간이 지나면 이어 쓰지 않고 전체 입력으로 리셋한다.
  m.closeAllWarm();hostsCreated=[];
  m._judgeTuning({gapMs:40});
  assert.equal((await judge('rt')).mode,'full');
  assert.equal((await judge('rt')).mode,'delta');
  await new Promise(resolve=>setTimeout(resolve,80));
  assert.equal((await judge('rt')).mode,'full','시간이 지나면 리셋');
  m._judgeTuning({gapMs:null});

  // 5) 규칙(rulesKey)이 바뀌면 호스트를 새로 만든다. 규칙을 모르는 예열(prewarm)은 호스트를 부수지 않는다.
  m.closeAllWarm();hostsCreated=[];
  assert.equal((await judge('rk',{rulesKey:'a'})).mode,'full');
  assert.equal((await judge('rk',{rulesKey:'a'})).mode,'delta');
  m.prewarmJudge('rk',project,'codex','model','low');
  assert.equal(hostsCreated.length,1,'예열이 호스트를 새로 만들면 안 된다');
  assert.equal((await judge('rk',{rulesKey:'a'})).mode,'delta','예열 뒤에도 이어 쓰기가 유지된다');
  assert.equal((await judge('rk',{rulesKey:'b'})).mode,'full','규칙이 바뀌면 새 호스트에서 전체 입력');
  assert.equal(hostsCreated.length,2);

  // 6) forceFull은 이어 쓸 수 있어도 새 대화로 전체 입력을 보낸다.
  assert.equal((await judge('rk',{rulesKey:'b'})).mode,'delta');
  assert.equal((await judge('rk',{rulesKey:'b',forceFull:true})).mode,'full');
  assert.equal((await judge('rk',{rulesKey:'b'})).mode,'delta');

  // 7) 보조 판정(room#aux)은 순위 판정 호스트와 따로 돈다: 순위 판정의 이어 쓰기를 깨지 않는다.
  m.closeAllWarm();hostsCreated=[];
  assert.equal((await judge('ra')).mode,'full');
  assert.equal((await m.runWarmJudge('ra#aux',project,'AUX PROMPT','codex','model','low')).mode,'full');
  assert.equal((await judge('ra')).mode,'delta','보조 판정 뒤에도 순위 판정은 이어 쓴다');
  assert.equal(hostsCreated.length,2);
  m.invalidateWarmJudge('ra');
  assert.ok(hostsCreated.every(host=>!host.alive),'순위 호스트를 닫으면 보조 호스트도 닫힌다');

  // 8) Claude: 이어 쓰기, 전체 입력이 필요하면 이미 쓴 호스트를 버리고 새로 띄운다.
  m.closeAllWarm();hostsCreated=[];
  assert.deepEqual(await modes('rc',3,{}),['full','delta','delta']);
  assert.equal((await Promise.all([1]).then(()=>judge('rc',{},'claude'))).mode,'full','provider가 바뀌면 새 호스트');
  m.closeAllWarm();hostsCreated=[];
  const claude=async(opts)=>(await judge('rcl',opts,'claude')).mode;
  assert.equal(await claude({}),'full');
  assert.equal(await claude({}),'delta');
  assert.equal(await claude({forceFull:true}),'full');
  assert.equal(hostsCreated.length,2,'Claude는 전체 입력을 보낼 때 쓴 호스트를 새로 띄운다');
  assert.equal(await claude({}),'delta');

  // 9) AGY: 같은 호스트를 이어 쓰고(full → delta), 호스트를 닫거나 새로 띄울 때만 대화를 정리한다.
  m.closeAllWarm();hostsCreated=[];
  const cleanedAgy=[];
  m._setAgyJudgeCleaner(id=>cleanedAgy.push(id));
  const agyRes1=await judge('ragy',{},'agy');
  const agyRes2=await judge('ragy',{},'agy');
  assert.equal(agyRes1.mode,'full');
  assert.equal(agyRes2.mode,'delta');
  assert.equal(hostsCreated.length,1);
  assert.equal(cleanedAgy.length,0,'이어 쓰는 동안은 대화를 정리하지 않는다');
  const agyRes3=await judge('ragy',{forceFull:true},'agy');
  assert.equal(agyRes3.mode,'full');
  assert.equal(hostsCreated.length,2,'전체 입력이 필요하면 쓴 호스트를 새로 띄운다');
  assert.deepEqual(cleanedAgy,[agyRes1.id],'호스트를 새로 띄울 때 이전 agy 대화를 정리한다');
  m.closeAllWarm();
  assert.deepEqual(cleanedAgy,[agyRes1.id,agyRes3.id],'호스트 종료 시 남은 agy 대화를 정리한다');
  const cleanupFailures=[];
  m._setAgyJudgeCleanupReporter(item=>cleanupFailures.push(item));
  m._setAgyJudgeCleaner(()=>{throw Object.assign(Error('mock cleanup denied'),{code:'EACCES'});});
  await judge('ragy-cleanup-fail',{},'agy');
  m.closeAllWarm();
  assert.equal(cleanupFailures.length,1,'agy 세션 정리 실패를 한 번 보고한다');
  assert.match(cleanupFailures[0].sessionId,/^t\d+-1$/);
  assert.equal(cleanupFailures[0].code,'EACCES');
  m._setAgyJudgeCleaner(null);
  m._setAgyJudgeCleanupReporter(null);

  m.closeAllWarm();
  console.log('Passed: judge thread reuse, 30-turn / 40k-token / time / rules resets, prewarm safety, forced full, aux host isolation, Claude host reuse, AGY judge cleanup.');
  process.exit(0);
})().catch(error=>{console.error(error);process.exit(1);});

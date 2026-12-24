'use strict';
// 판단(담당 정하기)·한 번짜리 조율 턴이 Codex·Claude 대화 목록에 남지 않는지 본다 (seq 7230: 11-25~12-01 사이
// Codex 목록에 판단·조율·시험 세션 34개가 쌓여 있었다). 한 번짜리 실행은 저장하지 않는 옵션을 붙여야 한다.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const src=fs.readFileSync(path.join(__dirname,'managed-codex.cjs'),'utf8');
const app=fs.readFileSync(path.join(__dirname,'codex-app-server.cjs'),'utf8');
assert.match(src,/if\(options\.rank&&provider==='codex'\)\{[\s\S]{0,400}'--ephemeral'/,'Codex exec judge runs without saving the session');
assert.match(src,/if\(options\.rank\)claudeArgs\.push\([^)]*'--no-session-persistence'/,'Claude judge runs without saving the session');
assert.match(app,/thread\/start',\{[^}]*ephemeral:true/,'warm Codex judge threads are ephemeral');
assert.match(app,/thread\?\.ephemeral!==true\)throw/,'a judge thread that would be saved is refused');
console.log('Passed: judge and one-shot coordination runs are not saved to Codex or Claude session lists.');

// #8199: 아무도 지명하지 않고 맥락이 약하면 직전에 말한 에이전트가 순위 1 (사용자 규칙, 예산·분산 힌트보다 우선).
const hubSrc=fs.readFileSync(path.join(__dirname,'hub.cjs'),'utf8');
assert.match(hubSrc,/Nobody named \(user rule, highest priority among the defaults below\)[^']*spoke immediately before this message[^']*Budget or cascade hints must not override this default/,'judge keeps the previous speaker for weak-context messages');
console.log('Passed: judge keeps the immediately preceding agent when nobody is named and context is weak.');

// #10488: Codex CLI 26.1218+에서 제거된 -c 키가 판정 인자에 들어가지 않는지 확인.
const managed=require('./managed-codex.cjs');
const codexCfg=managed._codexJudgeConfig();
assert.ok(codexCfg.includes('mcp_servers={}'),'codex judge disables mcp servers');
assert.ok(codexCfg.includes('tools.web_search=false'),'codex judge disables web_search');
for(const removed of ['include_apply_patch_tool','tools.view_image','features.skills']){
  assert.ok(!codexCfg.some(a=>a.startsWith(removed+'=')),`codex judge must not pass removed config field ${removed}`);
}

// #10488: 대체 판정(Claude Haiku)이 버전 숫자를 뗀 짧은 이름("헬륨")으로 답해도 parseRanks가 정확히 해석하는지 확인.
const vm=require('node:vm');
const addressing=require('./addressing.cjs');
const fnMatch=hubSrc.match(/function parseRanks\(raw,people\)\{[\s\S]*?\n\}/);
assert.ok(fnMatch,'parseRanks function must exist in hub.cjs');
const parseRanks=vm.runInThisContext('(addressing)=>('+fnMatch[0]+')')(addressing);
const roster=[
  {id:'o',name:'오퍼스 5.5'},
  {id:'hel',name:'헬륨 4'},
  {id:'n',name:'네온 4'},
  {id:'h',name:'하이쿠 5.5'}
];
const haikuShortReply=JSON.stringify({
  ranks:[
    {name:'오퍼스',rank:0,instruction:''},
    {name:'헬륨',rank:1,instruction:'이슈 조사'},
    {name:'네온',rank:0,instruction:''},
    {name:'하이쿠',rank:0,instruction:''}
  ],
  coordinate:false,coordinateMode:'work',opinionsFirst:false,
  direct:['헬륨'],wrapUp:false,
  workItems:[{text:'하이쿠 이슈 조사',owner:'헬륨'}]
});
const parsed=parseRanks(haikuShortReply,roster);
assert.equal(parsed.ranks.get('hel'),1);
assert.equal(parsed.ranks.get('h'),0);
assert.equal(parsed.ranks.get('o'),0);
assert.equal(parsed.direct.has('hel'),true);
assert.deepEqual(parsed.workItems,[{text:'하이쿠 이슈 조사',owner:'hel'}]);

// 마크다운 코드 펜스 뒤 본문에 중괄호가 섞여 있어도 앞 JSON 블록을 정상 해석한다.
const fencedReply='```json\n'+haikuShortReply+'\n```\n참고: {meta}';
assert.equal(parseRanks(fencedReply,roster).ranks.get('hel'),1);

// 알 수 없는 양수 순위 이름은 여전히 거절하고, hub.cjs는 bad_json을 judge-errors.log에 남긴다.
assert.throws(()=>parseRanks(JSON.stringify({ranks:[{name:'미등록',rank:1}]}),roster),/Invalid participant rank/);
assert.match(hubSrc,/logBadJson\(error\)/,'hub logs bad_json parse failure details');
assert.match(hubSrc,/primaryQuota\?\.minRemainingPct===0&&primaryQuota\.confidence==='measured'/, 'hub skips primary judge immediately when measured quota is 0%');

// #10488: warm judge가 usage_limit으로 실패하면 exec 폴백 재시도 없이 즉시 usage_limit을 던져 대체 판정으로 넘어간다.
(async()=>{
  managed._setJudgeHostFactory(()=>({
    alive:true,busy:false,threadId:null,turnsCompleted:0,
    async runTurn(){throw Error("You've hit your usage limit. Try again later.");},
    close(){}
  }));
  try{
    await assert.rejects(
      ()=>managed.runWarmJudge('r-limit',__dirname,'judge prompt','codex','gpt-6-luna','low'),
      err=>err&&err.cliCode==='usage_limit'
    );
  }finally{
    managed._setJudgeHostFactory(null);
    managed.closeAllWarm();
  }
  console.log('Passed: codex judge flags exclude removed CLI keys, usage_limit skips exec retry, and parseRanks resolves unambiguous short names & fenced JSON.');
})().catch(e=>{console.error(e);process.exit(1);});

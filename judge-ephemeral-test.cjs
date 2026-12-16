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
assert.match(fs.readFileSync(path.join(__dirname,'hub.cjs'),'utf8'),/Nobody named \(user rule, highest priority among the defaults below\)[^']*spoke immediately before this message[^']*Budget or cascade hints must not override this default/,'judge keeps the previous speaker for weak-context messages');
console.log('Passed: judge keeps the immediately preceding agent when nobody is named and context is weak.');

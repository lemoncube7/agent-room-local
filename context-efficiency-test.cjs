'use strict';
// 요청별 컨텍스트 차등화와 모델 효율(개입·한도·추천) 시험 (#8048 5단계).
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const insights=require('./work-insights.cjs');

// 1) 단순 질의 판정: hub.cjs의 isSimpleQuery를 소스에서 꺼내 실행한다.
const hub=fs.readFileSync(path.join(__dirname,'hub.cjs'),'utf8');
const fnSrc=hub.match(/function isSimpleQuery\(input,alert,hasOwnOpenTask\)\{[\s\S]*?\n\}/);
assert(fnSrc,'isSimpleQuery missing in hub.cjs');
const isSimpleQuery=new Function(fnSrc[0]+'\nreturn isSimpleQuery;')();
const human=(body,extra={})=>({author:'human:me',body,request:'r1',...extra});
assert.equal(isSimpleQuery(human('지금 배포 상태 알려줘?'),null,false),true,'short status question is simple');
assert.equal(isSimpleQuery(human('버전이 뭐야'),null,false),true);
assert.equal(isSimpleQuery(human('hub.cjs 고쳐줘 그리고 배포해'),null,false),false,'work request is not simple');
assert.equal(isSimpleQuery(human('상태 알려줘?'),null,true),false,'owner of an open task keeps full context');
assert.equal(isSimpleQuery(human('상태 알려줘?'),{task:1},false),false,'handoff alert turns keep full context');
assert.equal(isSimpleQuery(human('상태?\n그리고 길게'),null,false),false,'multi-line is not simple');
assert.equal(isSimpleQuery(human('x'.repeat(200)+'?'),null,false),false,'long messages are not simple');
assert.equal(isSimpleQuery({author:'agent-1',body:'상태?',request:'r'},null,false),false,'agent messages are not simple');
assert.equal(isSimpleQuery(human('/회의 상태?'),null,false),false,'flow commands are not simple');
assert.equal(isSimpleQuery(human('상태?',{request:'agent-flow:work:x'}),null,false),false);
// 소스 수준: 단순 질의 턴만 줄이고 고정 지침 순서는 그대로
assert(/historyShown=simpleQuery\?contextHistory\.slice\(-4\):contextHistory/.test(hub),'history capped at 4 for simple queries');
assert(/simpleQuery\?activeTasks\.map\(t=>'#'\+t\.id\+' · '/.test(hub),'task cards shrink to one line for simple queries');
const orderBefore=hub.match(/fullPrompt=\(compact&&!policyOutdated\?shortContext:''\)\+audience\+policyBlock\+/);
assert(orderBefore,'static instruction order (audience → policyBlock) unchanged');
// 줄어드는 양: 같은 작업 카드 5개로 한 줄 요약과 상세 JSON의 길이를 비교
const cards=Array.from({length:5},(_,i)=>({id:i+1,title:'작업 '+i+' '+'제목'.repeat(20),status:'open',owner_name:'오퍼스',revision:1,next:'다음 할 일 '.repeat(30),files:'a.cjs, b.cjs',done_when:'시험 통과'}));
const full=JSON.stringify(cards.map(t=>({id:t.id,title:t.title,status:t.status,owner:t.owner_name,revision:t.revision,doneWhen:t.done_when,files:t.files,next:t.next})));
const brief=cards.map(t=>'#'+t.id+' · '+t.owner_name+' · '+t.status).join(' | ');
assert(brief.length<full.length/5,'one-line summary is far shorter: '+brief.length+' vs '+full.length);

// 2) 개입 집계·한도·추천: 실제 스키마와 같은 열로 임시 DB를 만든다.
const db=new DatabaseSync(':memory:');
db.exec(`CREATE TABLE messages(seq INTEGER PRIMARY KEY, room TEXT, author TEXT, body TEXT, created TEXT, retracted INTEGER DEFAULT 0, relay_root INTEGER, request TEXT);
CREATE TABLE work_units(seq INTEGER PRIMARY KEY, room TEXT, kind TEXT, checklist TEXT, closing TEXT, closed_at TEXT, created TEXT, review TEXT);
CREATE TABLE agent_questions(id TEXT PRIMARY KEY, room TEXT, member TEXT, question TEXT, created TEXT, answered TEXT);
CREATE TABLE approval_logs(id TEXT PRIMARY KEY, room TEXT, member TEXT, name TEXT, tool TEXT, input TEXT, rule TEXT, decision TEXT, created TEXT, decided TEXT);
CREATE TABLE turn_usage(id INTEGER PRIMARY KEY, room TEXT, root INTEGER, message INTEGER, strategy TEXT, phase TEXT, provider TEXT, model TEXT, input INTEGER, cached INTEGER, output INTEGER, recorded_at TEXT, member TEXT, effort TEXT, ok INTEGER, duration_ms INTEGER, code TEXT);`);
const t0=Date.parse('2026-12-15T10:00:00Z'),iso=m=>new Date(t0+m*60000).toISOString();
const turn=(root,member,provider,model,min,ok=1)=>db.prepare("INSERT INTO turn_usage(room,root,strategy,phase,provider,model,input,cached,output,recorded_at,member,effort,ok,duration_ms) VALUES('r',?,'s','execution',?,?,10,5,5,?,?, 'high',?,30000)").run(root,provider,model,iso(min),member,ok);
// 요청 #1(열림 10:00~10:30): claude/sonnet이 마지막으로 답했고, 열려 있는 동안 사람 메시지 2개 (+ 처음 요청 자신은 세지 않음)
db.prepare("INSERT INTO work_units(seq,room,kind,checklist,created,closed_at) VALUES(1,'r','task','[]',?,?)").run(iso(0),iso(30));
for(const [seq,min] of [[1,0],[2,10],[3,20],[4,45]])db.prepare("INSERT INTO messages(seq,room,author,body,created) VALUES(?,'r','human:me','m',?)").run(seq,iso(min));
turn(1,'a','claude','sonnet',5);
// 질문 1건(a의 직전 턴 모델), 승인 기록 사용자 처리 1건 + 자동 허용 1건(세지 않음)
db.prepare("INSERT INTO agent_questions(id,room,member,question,created) VALUES('q','r','a','?',?)").run(iso(6));
db.prepare("INSERT INTO approval_logs(id,room,member,name,tool,input,decision,created) VALUES('p1','r','a','a','Bash','ls','allowed',?),('p2','r','a','a','Bash','ls','auto_allowed',?)").run(iso(7),iso(8));
for(let i=0;i<5;i++)turn(1,'a','claude','sonnet',31+i);
for(let i=0;i<2;i++)turn(9,'b','codex','gpt-6.3-astra',50+i);
const limits={claude:{windows:{five_hour:{utilization:0.9,resets_at:new Date(Date.now()+3600e3).toISOString()}}},codex:{windows:{primary:{utilization:0.2,resets_at:new Date(Date.now()+7200e3).toISOString()}}}};
const models=insights.modelEfficiency(db,'r',{limits});
assert(Array.isArray(models),'modelEfficiency returns a plain array');
assert.equal(Object.getOwnPropertyNames(models).includes('recommendations'),false,'no hidden recommendations property');
const sonnet=models.find(m=>m.model==='sonnet'),astra=models.find(m=>m.model==='gpt-6.3-astra');
assert.equal(sonnet.userInterventions,2+1+1,'2 follow-up messages + 1 question + 1 user-handled approval (auto-allowed and post-close messages excluded)');
assert.equal(astra.userInterventions,0);
assert.equal(sonnet.interventionRatePct,Math.round(4/sonnet.turns*100));
assert(sonnet.quotaPct!=null&&sonnet.quotaPct<=15,'quota reflects limits: '+sonnet.quotaPct);
assert(sonnet.quotaResetAt&&Date.parse(sonnet.quotaResetAt)>Date.now(),'reset time reflected');
assert(astra.quotaPct>=70);
// 3) 표본 부족이면 추천 보류, 충분하면 추천
const few=insights.recommendModels(models.filter(m=>m.turns<5));
assert.equal(few.status,'insufficient_sample');assert(/표본 부족/.test(few.message));assert.equal(few.coding,null);
const rec=insights.recommendModels(models);
assert.equal(rec.status,'ready');assert(/참고용/.test(rec.message));assert(rec.coding&&rec.coding.model==='sonnet','only models with ≥5 turns are recommended');
// 한도가 0인 모델은 추천에서 빠진다
assert.equal(insights.recommendModels([{provider:'claude',model:'x',turns:9,quotaPct:0}]).status,'insufficient_sample');
// 4) hub·화면 연결
assert(/recommendations:insights\.recommendModels\(models\)/.test(hub)&&/modelEfficiency\(db,args\.room\|\|null,\{limits:readLimits\(\)\}\)/.test(hub),'hub passes limits and returns recommendations');
const ui=fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
assert(ui.includes("'개입','한도'")&&ui.includes('참고용 · 모델 설정은 바꾸지 않음')&&ui.includes('표본 부족'),'screen shows interventions, advisory note, insufficient sample');
console.log('Passed: context efficiency (simple-query classification, interventions, limits/reset, recommendation gating).');

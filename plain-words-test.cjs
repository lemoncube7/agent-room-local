'use strict';
// "쉬운 말로 보기" 시험: index.html의 PLAIN_TERMS 표·변환 함수가 있고, 켜면 개발 용어가 쉬운 말로 바뀌는지,
// hub의 plainWords 설정이 기본 꺼짐으로 저장·허용되는지 본다. 실행: node plain-words-test.cjs
const fs=require('node:fs');const path=require('node:path');const assert=require('node:assert');
const html=fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
const hub=fs.readFileSync(path.join(__dirname,'hub.cjs'),'utf8');
const page=fs.readFileSync(path.join(__dirname,'remote-site/page.html'),'utf8');
const m=html.match(/const PLAIN_TERMS=\[[\s\S]*?\n\];/);assert(m,'PLAIN_TERMS table missing');
const fn=html.match(/function plainText\(t\)\{[^\n]*\}/);assert(fn,'plainText missing');
for(const name of ['applyPlainWords','setPlainWords','plain-words-toggle','MutationObserver'])assert(html.includes(name),name+' missing in index.html');
const {PLAIN_TERMS,plainText}=new Function(m[0]+'\n'+fn[0]+'\nreturn {PLAIN_TERMS,plainText};')();
assert(PLAIN_TERMS.length>=12,'terms table too small');
const expect={'임시 서브에이전트':'임시 보조 에이전트','서브에이전트':'보조 에이전트','판정 AI':'담당 정하는 AI','동시 응답':'모두 답함','자동 배정':'알맞은 에이전트만 답함','계층형':'메인 에이전트가 이끎','관리자형':'관리자가 맡겨 관리함','개발 (네트워크 차단)':'개발 (인터넷 없이)','개발 (네트워크 허용)':'개발 (인터넷 포함)','기존 대화 연결':'다른 터미널의 AI 데려오기','설정 도우미':'사용 길잡이','협업 작업':'함께 하는 작업'};
for(const [a,b] of Object.entries(expect))assert.strictEqual(plainText('x '+a+' y'),'x '+b+' y',a);
assert.strictEqual(plainText('임시 서브에이전트와 서브에이전트'),'임시 보조 에이전트와 보조 에이전트','longer term first');
assert.strictEqual(plainText('방'),'방');
// default screen must not carry easy words as default text (the PC table is the only place).
assert(/plainWords:c\.plainWords===true/.test(hub),'plainWords must default to off');
assert(/'quotaCascade','plainWords'[,\]]/.test(hub),'plainWords must be an allowed setting');
assert(!/plainWords|PLAIN_TERMS/.test(page),'remote page must not use the option');
console.log('Passed: plain-words test ('+PLAIN_TERMS.length+' terms).');

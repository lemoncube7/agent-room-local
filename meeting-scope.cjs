'use strict';
// 회의·조율 참가자 범위: 사용자 문장에 계열 지정("클로드계와 반중력계가 회의해", "코덱스 빼고 다 회의해",
// "계열별 대표 한 명씩")이 있으면 판정 AI 결과와 상관없이 허브가 참가자를 정한다. 판정 AI는 계열을 모르고
// 일부만 고르는 일이 있었기 때문이다(사용자 #7839: 5명을 요청했는데 2명만 참여).
// @arch 03#회의-참가자-범위
const FAMILIES=[
  {key:'claude',label:'클로드계',words:'클로드|claude'},
  {key:'agy',label:'반중력계',words:'반중력|안티그래비티|antigravity|제미나이|gemini'},
  {key:'codex',label:'코덱스계',words:'코덱스|codex'}
];
const familyKey=provider=>provider==='claude'?'claude':provider==='agy'?'agy':provider==='codex'?'codex':String(provider||'other');
const SUFFIX='\\s*(?:계열|계|전부|전원|모두|쪽)';
const includeRe=f=>new RegExp('(?:'+f.words+')'+SUFFIX,'i');
const excludeRe=f=>new RegExp('(?:'+f.words+')\\s*(?:계열|계)?\\s*(?:는|은|만|를|을)?\\s*(?:빼고|빼|제외|말고|없이)','i');
const repRe=/계열\s*별\s*(?:로\s*)?(?:대표\s*)?(?:한\s*명|1\s*명|하나|한\s*분)\s*씩|계열\s*별\s*대표|계열\s*대표/;
const allRe=/(?:다|모두|전원|전부|다\s*같이|나머지)\s*(?:가\s*|이\s*)?(?:회의|모여|토론|논의|참여|의견)|(?:에이전트|다들|모두|전원)\s*(?:회의|모여|토론|논의|의견)/;
// Only a request to hold one counts ("회의해", "토론하자", "의견 모아"). A mere mention ("어제 회의에서 …") or a refusal
// ("회의 말고 바로 고쳐") must not start a meeting with forced participants.
const meetingRe=/(?:회의|토론|논의)\s*(?:를\s*|을\s*)?(?:좀\s*)?(?:해|하자|합시다|하세요|하고|열어|열자|시작|진행)|의견\s*(?:을\s*)?(?:내|모아)|합의\s*(?:해|하자|봐)/;
const meetingNoRe=/(?:회의|토론|논의)\s*(?:는|은)?\s*(?:말고|빼고|하지\s*마|하지\s*말|없이|안\s*해|필요\s*없)/;
// members: [{id,name,provider,available,reason?}] → null (계열 지정 없음) | {target,present,missing,labels,mode}
function resolveMeetingScope(text,members){
  const body=String(text||'');
  if(!body||!Array.isArray(members)||!members.length)return null;
  const ex=FAMILIES.filter(f=>excludeRe(f).test(body));
  const inc=FAMILIES.filter(f=>!ex.includes(f)&&includeRe(f).test(body));
  const rep=repRe.test(body);
  if(!inc.length&&!ex.length&&!rep)return null;
  if(!inc.length&&!rep&&!allRe.test(body))return null; // "코덱스 빼고"만 있고 모두를 가리키는 말이 없으면 손대지 않는다
  const exKeys=new Set(ex.map(f=>f.key)),incKeys=new Set(inc.map(f=>f.key));
  let target;
  if(rep){
    const seen=new Set();target=[];
    const pool=members.filter(m=>!exKeys.has(familyKey(m.provider))&&(!incKeys.size||incKeys.has(familyKey(m.provider))));
    for(const m of [...pool].sort((a,b)=>(b.available?1:0)-(a.available?1:0)))if(!seen.has(familyKey(m.provider))){seen.add(familyKey(m.provider));target.push(m);}
  }else if(incKeys.size)target=members.filter(m=>incKeys.has(familyKey(m.provider)));
  else target=members.filter(m=>!exKeys.has(familyKey(m.provider)));
  if(!target.length)return null;
  const present=target.filter(m=>m.available),missing=target.filter(m=>!m.available);
  const labels=rep?['계열별 대표']:inc.length?inc.map(f=>f.label):ex.map(f=>f.label+' 제외');
  return {target:target.map(m=>m.id),present:present.map(m=>m.id),missing:missing.map(m=>({id:m.id,name:m.name,reason:m.reason||'참여 불가'})),labels,wantsMeeting:meetingRe.test(body)&&!meetingNoRe.test(body)};
}
module.exports={resolveMeetingScope,familyKey,FAMILIES,meetingRe};

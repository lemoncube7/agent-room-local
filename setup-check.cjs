'use strict';
// 새 Windows PC에 Agent Room을 설치하는 AI가 돌리는 점검 도구.
//   node setup-check.cjs doctor
//   node setup-check.cjs test-message --provider codex|claude|agy
//   node setup-check.cjs adopt-self --provider codex|claude|agy [--session 세션ID]
// 한국어 안내 줄을 출력하고 마지막 줄에 JSON 요약을 남긴다. 성공 0, 실패 1.
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const local = path.join(root,'local');
const providers = {codex:'Codex CLI',claude:'Claude Code',agy:'Antigravity'};
const TEST_ROOM = '기능 테스트';
const HELPER_ROOM = '사용 길잡이';
const TEST_TEXT = '파일은 수정하지 말고 한 줄로 인사해 주세요.';
const waitMs = Number(process.env.SETUP_CHECK_WAIT_MS) || 3*60*1000;
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
const say = text => console.log(text);

class Failure extends Error {
  constructor(message,detail={}) { super(message); this.detail = detail; }
}

// 실행 중인 허브는 local/hub.json(주소·토큰)과 local/browser-key(화면 접속 키)로 찾는다.
function connection() {
  let info,key;
  try {
    info = JSON.parse(fs.readFileSync(path.join(local,'hub.json'),'utf8'));
    key = fs.readFileSync(path.join(local,'browser-key'),'utf8').trim();
  } catch {
    throw new Failure('Agent Room 허브 정보를 찾지 못했어요. 이 설치 폴더에서 Agent Room.exe를 실행하거나 setup.ps1 -Apply -Connect(또는 node hub.cjs 데몬)로 허브를 켠 뒤 다시 실행해 주세요.',{reason:'hub_not_running'});
  }
  const url = new URL(info.url);
  if (url.protocol!=='http:' || url.hostname!=='127.0.0.1') throw new Failure('허브 주소가 이 PC의 주소가 아니에요.',{reason:'bad_hub_address'});
  return {origin:url.origin,token:info.token,key};
}

async function request(route,options) {
  const hub = connection();
  let response;
  try {
    response = await fetch(hub.origin+route,{...options(hub),signal:AbortSignal.timeout(90000)});
  } catch (error) {
    throw new Failure('허브에 접속하지 못했어요. Agent Room이 켜져 있는지 확인해 주세요. ('+(error.cause?.code||error.message)+')',{reason:'hub_unreachable'});
  }
  const data = await response.json().catch(()=>({}));
  if (!response.ok) throw new Failure('허브가 요청을 거절했어요: '+(data.error||'HTTP '+response.status),{reason:'hub_rejected',status:response.status});
  return data;
}

const control = (action,params={}) => request('/control',hub=>({method:'POST',
  headers:{'Content-Type':'application/json',Origin:hub.origin,Cookie:'agent_room='+hub.key},
  body:JSON.stringify({action,...params})}));
const readState = (room) => request('/state'+(room?'?logs=0&room='+encodeURIComponent(room):'?logs=0'),
  hub=>({headers:{Authorization:'Bearer '+hub.token}}));

function checkWritable(folder) {
  const probe = path.join(folder,'.setup-check-'+process.pid);
  try { fs.writeFileSync(probe,'ok',{flag:'wx'}); fs.rmSync(probe,{force:true}); return true; }
  catch { return false; }
}

function underOneDrive(folder) {
  const target = path.resolve(folder).toLowerCase();
  const known = [process.env.OneDrive,process.env.OneDriveConsumer,process.env.OneDriveCommercial]
    .filter(Boolean).map(item=>path.resolve(item).toLowerCase());
  return known.some(item=>target===item || target.startsWith(item+path.sep)) ||
    target.split(/[\\/]/).some(part=>/^onedrive( - .*)?$/.test(part));
}

async function doctor() {
  const checks = [], fixes = [], warnings = [];
  const add = (id,ok,label,detail,fix) => {
    checks.push({id,ok,label,detail});
    say((ok?'[정상] ':'[문제] ')+label+': '+detail);
    if (!ok && fix) fixes.push(fix);
  };
  const major = Number(process.versions.node.split('.')[0]);
  add('node',major>=24,'Node.js','v'+process.versions.node,'Node.js 24 이상을 설치한 뒤 Agent Room을 다시 실행하세요.');
  add('writable',checkWritable(root),'설치 폴더 쓰기',root,'쓰기 가능한 폴더(예: %LOCALAPPDATA%\\Agent-Room)에 압축을 다시 푸세요.');
  if (underOneDrive(root)) {
    const text = '설치 폴더가 OneDrive 아래예요. 대화 DB가 동기화 중에 잠기거나 깨질 수 있으니 OneDrive 밖으로 옮기는 것을 권해요.';
    warnings.push(text);
    say('[주의] '+text);
  }
  if (process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy) {
    const np = process.env.NO_PROXY || process.env.no_proxy || '';
    if (!/(?:^|,)127\.0\.0\.1(?:,|$)/.test(np)) {
      const text = '프록시 환경 변수(HTTP_PROXY/HTTPS_PROXY)가 설정돼 있지만 NO_PROXY에 127.0.0.1,localhost가 빠져 있습니다. 로컬 허브 통신이 막히면 NO_PROXY에 추가해 주세요.';
      warnings.push(text);
      say('[주의] '+text);
    }
  }
  try {
    const {diagnosis} = await control('diagnose');
    add('hub',true,'로컬 허브','접속됨');
    for (const item of diagnosis.items) {
      if (item.id==='hub' || item.id==='gitbash') continue;
      // 원격 연결은 첫 설치에 필요하지 않다.
      if (item.id==='remote' && !item.ok) { warnings.push(item.label+': '+item.detail); say('[주의] '+item.label+': '+item.detail); continue; }
      add(item.id,item.ok,item.label,item.detail,item.label+' 문제를 해결하세요: '+item.detail);
    }
    const state = await readState();
    const setup = state.cliSetup || {};
    for (const [id,name] of Object.entries(providers)) {
      const info = setup[id];
      say('  - '+name+': '+(info?.installed?'설치 확인됨':info?.installing?'설치 창이 열린 상태(아직 확인 안 됨)':'설치 안 됨'));
    }
    if (!Object.values(setup).some(info=>info?.installed) && checks.every(item=>item.id!=='cli')) {
      add('cli',false,'AI CLI','설치 확인된 CLI가 없어요','Codex, Claude Code, Antigravity 중 하나를 설치하고 로그인하세요.');
    }
    if (setup.claude?.installed) {
      const git = state.gitBash || {};
      add('gitbash',Boolean(git.found),'Git Bash(Claude Code 필수)',git.found?git.path||'있음':git.installing?'설치 중':'없음',
        'Git for Windows를 설치하세요: winget install --id Git.Git --exact --accept-source-agreements --accept-package-agreements');
    }
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    add('hub',false,'로컬 허브',error.message,'Agent Room.exe를 실행하거나 setup.ps1 -Apply -Connect(또는 node hub.cjs 데몬)로 허브를 켠 뒤 doctor를 다시 돌리세요.');
  }
  const ok = checks.every(item=>item.ok);
  if (ok) say('다음 단계: node setup-check.cjs test-message --provider <설치 확인된 CLI>');
  else fixes.forEach((text,index)=>say('다음에 할 일 '+(index+1)+'. '+text));
  return {ok,checks,warnings,next:fixes};
}

async function ensureRoom(name) {
  const state = await readState();
  const existing = state.rooms.find(room=>room.name===name);
  if (existing) return {id:existing.id,created:false};
  const made = await control('create',{name});
  return {id:made.createdRoom,created:true};
}

async function addAgent(room,params) {
  const before = new Set((await readState(room)).members.map(member=>member.id));
  const after = await control('new_agent',{room,...params});
  const added = (after.members || (await readState(room)).members).find(member=>!before.has(member.id) && member.provider===params.provider);
  if (!added) throw new Failure('에이전트가 방에 추가되지 않았어요.',{reason:'agent_not_added'});
  return added.id;
}

async function until(read,label) {
  const end = Date.now()+waitMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now()>=end) throw new Failure(label+'을(를) '+Math.round(waitMs/1000)+'초 안에 받지 못했어요. Agent Room 화면에서 로그인 안내나 승인 카드를 확인해 주세요.',{reason:'timeout'});
    await sleep(1000);
  }
}

function agentFailure(member) {
  const text = member.cliError?.message || member.cliError?.cliCode || member.state;
  return new Failure('에이전트가 시작하지 못했어요: '+text+' (CLI 로그인 상태를 확인해 주세요)',{reason:'agent_failed',cliError:member.cliError||null});
}

async function testMessage({provider}) {
  const room = await ensureRoom(TEST_ROOM);
  say((room.created?'방을 만들었어요: ':'기존 방을 씁니다: ')+TEST_ROOM);
  let member = (await readState(room.id)).members.find(item=>item.room===room.id && item.provider===provider && item.state==='approved' && !item.paused);
  const agent = member ? member.id : await addAgent(room.id,{provider,name:providers[provider]+' 테스트'});
  say(providers[provider]+' 에이전트를 준비하는 중이에요.');
  await until(async()=>{
    member = (await readState(room.id)).members.find(item=>item.id===agent);
    if (!member) throw new Failure('에이전트가 방에서 사라졌어요.',{reason:'agent_missing'});
    if (member.state==='start_failed') throw agentFailure(member);
    return member.state==='approved' && !member.busy;
  },'에이전트 시작');
  const lastSeq = Math.max(0,...(await readState(room.id)).messages.map(message=>message.seq));
  const sent = await control('user_message',{room:room.id,text:TEST_TEXT});
  const mine = (sent.messages || (await readState(room.id)).messages).filter(message=>message.seq>lastSeq && message.body===TEST_TEXT).at(-1);
  const after = mine?.seq ?? lastSeq;
  say('보냄: '+TEST_TEXT);
  let answeredAt = 0;
  const reply = await until(async()=>{
    const state = await readState(room.id);
    const answer = state.messages.find(message=>message.seq>after && message.author===agent && !/^(interim|progress|receipt|coord):/.test(message.request||''));
    if (answer) return answer;
    const delivery = state.deliveries.find(item=>item.seq===after && item.member===agent);
    const current = state.members.find(item=>item.id===agent);
    if (delivery && ['failed','start_failed'].includes(delivery.state)) throw agentFailure(current||{state:delivery.state});
    if (delivery?.state==='answered') {
      answeredAt ||= Date.now();
      if (Date.now()-answeredAt>5000) {
        if (current?.cliError) throw agentFailure(current);
        throw new Failure('에이전트가 요청을 처리했지만 방에 답이 남지 않았어요. 잠시 뒤(15초 이상) 다시 실행해 주세요.',{reason:'no_reply'});
      }
    }
    return null;
  },'답변');
  // 실패 안내는 시스템 명의가 아니라 에이전트의 오류 상태로 남는다.
  const current = (await readState(room.id)).members.find(item=>item.id===agent);
  if (current?.cliError) throw agentFailure(current);
  say('받은 답: '+reply.body.replace(/\s+/g,' ').slice(0,300));
  return {ok:true,provider,room:room.id,agent,reply:reply.body};
}

const samePath = (a,b) => path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();

async function pickSession(provider,requested) {
  const {sessions} = await control('list_sessions',{provider});
  if (requested) {
    const found = sessions.find(session=>session.id===requested);
    if (!found) say('세션 목록(최근 15개)에는 없지만 지정한 ID를 그대로 씁니다: '+requested);
    return found || {id:requested,label:requested};
  }
  // CLI가 자기 세션 ID를 환경 변수로 알려 주면 그것이 가장 확실하다.
  const own = provider==='codex' ? process.env.CODEX_THREAD_ID : provider==='claude' ? process.env.CLAUDE_CODE_SESSION_ID : '';
  if (own) return sessions.find(session=>session.id===own) || {id:own,label:'현재 세션('+own+')'};
  const here = sessions.filter(session=>session.project && samePath(session.project,process.cwd()));
  const refuse = (message,candidates) => {
    candidates.forEach(session=>say('  - '+session.id+'  '+session.label));
    throw new Failure(message+' 본인 세션 ID를 --session <세션ID>로 지정해 주세요.',{reason:'ambiguous_session',candidates:candidates.map(({id,label})=>({id,label}))});
  };
  if (!here.length) refuse('현재 폴더('+process.cwd()+')에서 만든 '+providers[provider]+' 세션을 찾지 못했어요.',sessions.slice(0,5));
  // 목록은 최근 순이다. 이름표의 시각("MM/DD HH:mm")이 2분 안에 몰려 있으면 어느 것이 호출자인지 알 수 없다.
  const stamp = session => {
    const [,month,day,hour,minute] = /^(\d\d)\/(\d\d) (\d\d):(\d\d)/.exec(session.label) || [];
    return month ? Date.UTC(2000,month-1,day,hour,minute) : null;
  };
  if (here.length>1) {
    const [first,second] = [stamp(here[0]),stamp(here[1])];
    if (first===null || second===null || Math.abs(first-second)<=2*60*1000) refuse('현재 폴더에 방금 쓴 세션이 여러 개라 고를 수 없어요.',here.slice(0,5));
  }
  return here[0];
}

async function adoptSelf({provider,session}) {
  const picked = await pickSession(provider,session);
  say('이어받을 세션: '+picked.id+'  '+picked.label);
  const room = await ensureRoom(HELPER_ROOM);
  say((room.created?'방을 만들었어요: ':'기존 방을 씁니다: ')+HELPER_ROOM);
  const state = await readState(room.id);
  // /state는 세션 ID를 내보내지 않으므로, 어느 세션을 어떤 에이전트로 넣었는지 따로 적어 둔다.
  const recordFile = path.join(local,'setup-check.json');
  let adopted = {};
  try { adopted = JSON.parse(fs.readFileSync(recordFile,'utf8')); } catch {}
  const already = state.members.find(member=>member.room===room.id && member.id===adopted[picked.id]);
  const agent = already ? already.id : await addAgent(room.id,{provider,name:'사용 길잡이',role:'사용 길잡이 · 설치 도우미',thread:picked.id});
  fs.writeFileSync(recordFile,JSON.stringify({...adopted,[picked.id]:agent}));
  say(already?'이 세션은 이미 사용 길잡이 방에 있어요.':'사용 길잡이 방에 현재 설치 담당 에이전트를 넣었어요.');
  say('같은 세션을 지금 이 창과 Agent Room에서 동시에 쓰지 마세요. 이 창의 작업을 마친 뒤 방에서 말을 걸어 주세요.');
  return {ok:true,provider,room:room.id,agent,session:picked.id,reused:Boolean(already)};
}

function parse(argv) {
  const [command,...rest] = argv;
  const options = {};
  for (let i=0;i<rest.length;i+=2) {
    const name = /^--(provider|session)$/.exec(rest[i])?.[1];
    if (!name || !rest[i+1]) throw new Failure('알 수 없는 옵션이에요: '+rest[i],{reason:'usage'});
    options[name] = rest[i+1];
  }
  return {command,options};
}

async function main() {
  let command = process.argv[2] || '';
  try {
    const parsed = parse(process.argv.slice(2));
    const run = {doctor,'test-message':testMessage,'adopt-self':adoptSelf}[parsed.command];
    if (!run) throw new Failure('사용법: node setup-check.cjs doctor | test-message --provider codex|claude|agy | adopt-self --provider codex|claude|agy [--session ID]',{reason:'usage'});
    if (parsed.command!=='doctor' && !Object.hasOwn(providers,parsed.options.provider||''))
      throw new Failure('--provider 에 codex, claude, agy 중 하나를 지정해 주세요.',{reason:'usage'});
    const result = await run(parsed.options);
    say(JSON.stringify({command,...result}));
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    say('[실패] '+error.message);
    say(JSON.stringify({command,ok:false,error:error.message,...(error.detail||{})}));
    process.exitCode = 1;
  }
}

main();

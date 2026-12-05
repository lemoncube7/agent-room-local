'use strict';
// setup-check.cjs를 임시 허브(모의 CLI)에서 돌려 본다. 실행: node setup-check-test.cjs
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(),'agent-room-setup-check-'));
const home = path.join(root,'home');
for (const name of fs.readdirSync(__dirname)) {
  if ((/\.(cjs|mjs|ps1)$/.test(name) || name==='index.html' || name==='VERSION') && !/-test\.cjs$/.test(name))
    fs.copyFileSync(path.join(__dirname,name),path.join(root,name));
}
fs.cpSync(path.join(__dirname,'remote-site'),path.join(root,'remote-site'),{recursive:true});
fs.mkdirSync(path.join(root,'.codex'));
fs.writeFileSync(path.join(root,'.codex/config.toml'),'');
fs.mkdirSync(path.join(root,'local'));
fs.writeFileSync(path.join(root,'local/cli.json'),JSON.stringify({codex:process.execPath}));
// 모의 CLI: 인사에는 한 줄로 답한다.
fs.writeFileSync(path.join(root,'managed-codex.cjs'),`
exports.diagnoseCliFailure=()=>({cliCode:'cli_error'});
exports.discoverModels=async()=>[];
exports.cliCommand=()=>null;
exports.runCodex=async(project,prompt,session)=>({id:session||'mock-thread',reply:prompt.includes('한 줄로 인사해')?'안녕하세요, 설치 점검 답이에요. #'+process.hrtime.bigint():'[[AGENT_ROOM_NO_REPLY]]'});
`);

const sessionId = '11111111-2222-4333-8444-555555555555';
const otherId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const projectDir = path.join(root,'project');
fs.mkdirSync(projectDir);
const sessions = path.join(home,'.codex','sessions','2026');
fs.mkdirSync(sessions,{recursive:true});
function writeSession(id,ageMinutes) {
  const file = path.join(sessions,'rollout-'+id+'.jsonl');
  fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id,cwd:projectDir}})+'\n');
  const when = new Date(Date.now()-ageMinutes*60000);
  fs.utimesSync(file,when,when);
}

const env = {...process.env,ROOM_PORT:'0',AGENT_ROOM_PROJECT:root,USERPROFILE:home,HOME:home,SETUP_CHECK_WAIT_MS:'40000'};
delete env.CODEX_THREAD_ID;
delete env.CLAUDE_CODE_SESSION_ID;
delete env.OneDrive; delete env.OneDriveConsumer; delete env.OneDriveCommercial;

function check(args,cwd=root) {
  return new Promise(resolve=>{
    const child = spawn(process.execPath,[path.join(root,'setup-check.cjs'),...args],{cwd,env});
    let output = '';
    child.stdout.on('data',piece=>output+=piece);
    child.stderr.on('data',piece=>output+=piece);
    child.on('close',code=>{
      const last = output.trim().split(/\r?\n/).at(-1);
      let summary = null;
      try { summary = JSON.parse(last); } catch {}
      assert.ok(summary,'마지막 줄이 JSON 요약이어야 한다:\n'+output);
      resolve({code,output,summary});
    });
  });
}

async function main() {
  let hub;
  try {
    // 허브가 꺼진 상태
    const offline = await check(['doctor']);
    assert.equal(offline.code,1);
    assert.equal(offline.summary.checks.find(item=>item.id==='hub').ok,false);
    assert.equal((await check(['test-message','--provider','codex'])).summary.reason,'hub_not_running');
    assert.equal((await check(['test-message','--provider','nope'])).summary.reason,'usage');

    hub = spawn(process.execPath,[path.join(root,'hub.cjs')],{env,stdio:['ignore','pipe','pipe']});
    let errors = '';
    hub.stderr.on('data',piece=>errors+=piece);
    const end = Date.now()+20000;
    while (!fs.existsSync(path.join(root,'local/hub.json'))) {
      assert.ok(Date.now()<end && hub.exitCode===null,'임시 허브가 시작되지 않았어요\n'+errors);
      await new Promise(resolve=>setTimeout(resolve,200));
    }

    const doctor = await check(['doctor']);
    for (const id of ['node','writable','hub','db','project','cli']) {
      assert.equal(doctor.summary.checks.find(item=>item.id===id)?.ok,true,id+'\n'+doctor.output);
    }
    assert.equal(doctor.code,doctor.summary.ok?0:1);

    const first = await check(['test-message','--provider','codex']);
    assert.equal(first.code,0,first.output);
    assert.match(first.summary.reply,/설치 점검 답/);
    const second = await check(['test-message','--provider','codex']);
    assert.equal(second.code,0,second.output);
    assert.equal(second.summary.room,first.summary.room,'기능 테스트 방을 다시 쓴다');
    assert.equal(second.summary.agent,first.summary.agent,'에이전트를 다시 쓴다');

    const none = await check(['adopt-self','--provider','codex'],projectDir);
    assert.equal(none.summary.reason,'ambiguous_session',none.output);
    writeSession(sessionId,1);
    writeSession(otherId,1);
    const ambiguous = await check(['adopt-self','--provider','codex'],projectDir);
    assert.equal(ambiguous.code,1);
    assert.equal(ambiguous.summary.reason,'ambiguous_session',ambiguous.output);
    writeSession(otherId,300);
    const adopted = await check(['adopt-self','--provider','codex'],projectDir);
    assert.equal(adopted.code,0,adopted.output);
    assert.equal(adopted.summary.session,sessionId);
    const again = await check(['adopt-self','--provider','codex','--session',sessionId],projectDir);
    assert.equal(again.summary.reused,true,again.output);
    assert.equal(again.summary.agent,adopted.summary.agent);
    console.log('Passed: setup-check doctor (offline and online), test message round trip with room reuse, session adoption with ambiguity refusal.');
  } finally {
    hub?.kill();
    await new Promise(resolve=>setTimeout(resolve,500));
    try { fs.rmSync(root,{recursive:true,force:true}); } catch {}
  }
}

main().catch(error=>{console.error(error);process.exitCode=1;});

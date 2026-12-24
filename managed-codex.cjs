'use strict';
// 상주 호스트(bridge.cjs host)는 숨긴 자기 콘솔을 갖고 뜬다(AGENT_ROOM_HIDDEN_CONSOLE=1). 그 안에서는 CLI를 windowsHide 없이 띄워
// 숨긴 콘솔을 물려받게 한다. windowsHide(CREATE_NO_WINDOW)로 띄우면 CLI가 콘솔 없이 시작해, CLI가 안에서 띄우는 cmd·셸에
// 새 콘솔이 생기고 Windows Terminal 창이 잠깐 보인다(v1.0.86). 허브 프로세스 안에서는 예전처럼 windowsHide를 쓴다.
const HIDE_CONSOLE=process.env.AGENT_ROOM_HIDDEN_CONSOLE!=='1';
// Antigravity CLI는 실행될 때 스스로 백그라운드 업데이터(agy --bg-updater)를 콘솔 없이 띄우고, 그 업데이터가 agy --version을
// 실행하면서 새 콘솔이 생겨 Windows Terminal 창이 잠깐 보였다(콘솔 감시로 21:31:32에 확인, 사용자 요청 seq 5934~5940).
// 이 프로세스(허브·상주 호스트)와 자식 전부에 자동 업데이트 끄기를 넘긴다. CLI 업데이트는 앱의 CLI 버전 안내로 한다.
// '1'로는 v1.0.87에서 업데이터가 계속 떴다(21:53:03 감시 기록). 'true'를 쓴다.
if(!process.env.AGY_CLI_DISABLE_AUTO_UPDATE||process.env.AGY_CLI_DISABLE_AUTO_UPDATE==='1')process.env.AGY_CLI_DISABLE_AUTO_UPDATE='true';
const {execFile,execFileSync,spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const appVersion = (()=>{try{return fs.readFileSync(path.join(__dirname,'VERSION'),'utf8').trim()||'0.0.0';}catch{return '0.0.0';}})();

function cliSettings(){
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname,'local','cli.json'),'utf8').replace(/^\uFEFF/,''));
  } catch (error) {
    if(error.code!=='ENOENT')throw error;
    return {};
  }
}
let cachedStoreCodex;
function findWindowsStoreCodex() {
  if (process.platform !== 'win32') return null;
  if (cachedStoreCodex && fs.existsSync(cachedStoreCodex)) return cachedStoreCodex;
  try {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const loc = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'], { encoding: 'utf8', windowsHide: true, timeout: 4000 }).trim();
    const exe = loc ? path.join(loc, 'app', 'resources', 'codex.exe') : '';
    if (exe && fs.existsSync(exe)) { cachedStoreCodex = exe; return exe; }
  } catch {}
  return null;
}
function cliCommand(provider) {
  const rawEnv=process.env['AGENT_ROOM_'+provider.toUpperCase()];
  const env=rawEnv&&(fs.existsSync(rawEnv)||!/[\\/]/.test(rawEnv))?rawEnv:null;
  const saved=cliSettings();
  const npm = process.env.APPDATA ? path.join(process.env.APPDATA,'npm','node_modules') : null;
  const winget = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA,'Microsoft','WinGet','Links') : null;
  const defaults = provider==='claude'
    ? [path.join(os.homedir(),'.local','bin','claude.exe'), winget && path.join(winget,'claude.exe'), npm && path.join(npm,'@anthropic-ai','claude-code','bin','claude.exe'), npm && path.join(npm,'@anthropic-ai','claude-code','cli.js')]
    : provider==='agy'?[process.env.LOCALAPPDATA&&path.join(process.env.LOCALAPPDATA,'agy','bin','agy.exe')]:[findWindowsStoreCodex(), winget && path.join(winget,'codex.exe'), npm && path.join(npm,'@openai','codex','bin','codex.js')];
  const executable = env || [saved?.[provider],...defaults].find(candidate=>candidate&&fs.existsSync(candidate));
  if(executable && /\.(?:cjs|mjs|js)$/i.test(executable))return [process.execPath, executable];
  return [executable || provider];
}

function recordToolStat(target, name, { calls = 0, errors = 0, inputChars = 0, outputChars = 0 } = {}) {
  const key = String(name || 'unknown').trim().slice(0, 80) || 'unknown';
  target.toolStats ??= {};
  const row = target.toolStats[key] || (target.toolStats[key] = { calls: 0, errors: 0, inputChars: 0, outputChars: 0, estTokens: 0, source: 'estimated' });
  row.calls += calls;
  row.errors += errors;
  row.inputChars += inputChars;
  row.outputChars += outputChars;
  row.estTokens = Math.round((row.inputChars + row.outputChars) / 4);
}
const agyCumulativeUsage = new Map();
let agyUsageLoaded = false;
const defaultAgyBaselineFile = () => path.join(__dirname, 'local', 'agy-usage-baselines.json');
function loadAgyBaselines(file = defaultAgyBaselineFile()) {
  try {
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === 'object') agyCumulativeUsage.set(k, v);
      }
    }
  } catch {}
}
function saveAgyBaselines(file = defaultAgyBaselineFile()) {
  try {
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) return;
    const obj = Object.fromEntries(agyCumulativeUsage);
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(obj));
    try { fs.renameSync(tmp, file); } catch {
      try { fs.writeFileSync(file, JSON.stringify(obj)); } finally { try { fs.unlinkSync(tmp); } catch {} }
    }
  } catch {}
}
function applyAgyCumulativeDelta(sessionId, usage, { baselineFile = null, resetCache = false } = {}) {
  if (!usage || typeof usage !== 'object') return usage;
  if (resetCache) { agyCumulativeUsage.clear(); agyUsageLoaded = false; }
  const storeFile = baselineFile || defaultAgyBaselineFile();
  if (baselineFile || !agyUsageLoaded) {
    loadAgyBaselines(storeFile);
    if (!baselineFile) agyUsageLoaded = true;
  }
  const cur = {
    inputTokens: Math.max(0, Number(usage.inputTokens) || 0),
    cachedInputTokens: Math.max(0, Number(usage.cachedInputTokens) || 0),
    cacheCreationInputTokens: Math.max(0, Number(usage.cacheCreationInputTokens) || 0),
    uncachedInputTokens: Math.max(0, Number(usage.uncachedInputTokens) || 0),
    outputTokens: Math.max(0, Number(usage.outputTokens) || 0),
    costUsd: Math.max(0, Number(usage.costUsd) || 0)
  };
  cur.cachedInputTokens = Math.min(cur.cachedInputTokens, cur.inputTokens);
  if (!sessionId) return { ...usage, ...cur };
  const prev = agyCumulativeUsage.get(sessionId);
  agyCumulativeUsage.set(sessionId, cur);
  if (agyCumulativeUsage.size > 200) {
    const firstKey = agyCumulativeUsage.keys().next().value;
    if (firstKey) agyCumulativeUsage.delete(firstKey);
  }
  saveAgyBaselines(storeFile);
  if (!prev || cur.inputTokens < prev.inputTokens || cur.outputTokens < prev.outputTokens) {
    return { ...usage, ...cur };
  }
  const inputTokens = Math.max(0, cur.inputTokens - prev.inputTokens);
  const cachedInputTokens = Math.min(inputTokens, Math.max(0, cur.cachedInputTokens - prev.cachedInputTokens));
  const cacheCreationInputTokens = Math.min(inputTokens, Math.max(0, cur.cacheCreationInputTokens - prev.cacheCreationInputTokens));
  const uncachedInputTokens = Math.max(0, cur.uncachedInputTokens - prev.uncachedInputTokens);
  const outputTokens = Math.max(0, cur.outputTokens - prev.outputTokens);
  const costUsd = Math.max(0, cur.costUsd - prev.costUsd);
  return { ...usage, inputTokens, cachedInputTokens, cacheCreationInputTokens, uncachedInputTokens, outputTokens, costUsd };
}
const AGY_CONTROL_TAG_RE = /^\s*\[\[(?:ITEM|CHECKLIST|CLOSE|ARCH|DECISION|REVIEW|CALL|NEXT|FORWARD|AFTER|HANDOFF_[A-Z]+|DELEGATE|SPAWN|DONE|CONTINUE|WAIT|ROTATE_SESSION|EFFORT|IMPORTANT)(?::[^\r\n]*)?\]\]\s*$/i;
function stripFlushedAgyInterims(reply, flushedInterims) {
  let trimmed = String(reply || '').trim();
  if (!trimmed || !Array.isArray(flushedInterims) || !flushedInterims.length) return trimmed;
  const keptTags = [];
  for (const sent of flushedInterims) {
    if (!sent || !trimmed.startsWith(sent)) continue;
    const rest = trimmed.slice(sent.length);
    const cut = rest && !rest.startsWith('\n') && !rest.startsWith('\r') ? sent.lastIndexOf('\n') : sent.length;
    if (cut <= 0) continue;
    const removed = trimmed.slice(0, cut);
    for (const line of removed.split(/\r?\n/)) {
      if (AGY_CONTROL_TAG_RE.test(line)) keptTags.push(line.trim());
    }
    trimmed = trimmed.slice(cut).trim();
  }
  if (keptTags.length) {
    const missing = keptTags.filter(t => !trimmed.includes(t));
    if (missing.length) trimmed = (trimmed ? trimmed + '\n' : '') + missing.join('\n');
  }
  return trimmed;
}
function sumUsage(target,source,fallbackTurns=0){
  // Claude: input_tokens excludes cache reads/writes, so add them. Codex: input_tokens already includes
  // cached_input_tokens (a subset), so adding it again would double count.
  const cached=Number(source?.cache_read_input_tokens??source?.cache_read_tokens??source?.cached_input_tokens??0);
  const cacheCreation=Number(source?.cache_creation_input_tokens??source?.cache_creation_tokens??0);
  const codexStyle=source?.cached_input_tokens!=null&&source?.cache_read_input_tokens==null;
  const rawInput=Number(source?.input_tokens??source?.inputTokens??0);
  const uncached=codexStyle?Math.max(0,rawInput-(Number.isFinite(cached)?cached:0)):rawInput;
  const input=rawInput+(codexStyle?0:(Number.isFinite(cached)?cached:0)+(Number.isFinite(cacheCreation)?cacheCreation:0));
  target.cachedInputTokens=(target.cachedInputTokens||0)+(Number.isFinite(cached)?cached:0);
  target.cacheCreationInputTokens=(target.cacheCreationInputTokens||0)+(Number.isFinite(cacheCreation)?cacheCreation:0);
  target.uncachedInputTokens=(target.uncachedInputTokens||0)+(Number.isFinite(uncached)?uncached:0);
  const output=Number(source?.output_tokens??source?.outputTokens??0);
  const cost=Number(source?.total_cost_usd??source?.cost_usd??0);
  const turns=Number(source?.num_turns??fallbackTurns);
  target.turns+=Number.isFinite(turns)?turns:fallbackTurns;
  target.inputTokens+=Number.isFinite(input)?input:0;
  target.outputTokens+=Number.isFinite(output)?output:0;
  target.costUsd+=Number.isFinite(cost)?cost:0;
}
function summarizeDiagnostic(diagnostic){
  const lines=String(diagnostic||'').split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  for(let i=lines.length-1;i>=0;i--){
    const line=lines[i];
    if(line.startsWith('{')){
      try{
        const obj=JSON.parse(line);
        const msg=obj.error?.message||obj.error||obj.message||obj.result||obj.response;
        if(typeof msg==='string'&&msg.trim())return msg.trim().replace(/\s+/g,' ').slice(0,220);
      }catch{}
    }
    if(/error|fail|exception|denied|invalid|refused|limit|expired|not found|unknown/i.test(line))
      return line.replace(/\s+/g,' ').slice(0,220);
  }
  return lines.length?lines.at(-1).replace(/\s+/g,' ').slice(0,220):'';
}
function parseCodex(stdout, session) {
  const events = stdout.split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const usage={turns:0,inputTokens:0,outputTokens:0,costUsd:0};
  for(const event of events){
    if(event.type==='turn.completed'&&event.usage)sumUsage(usage,event.usage,1);
    if(event.type==='item.completed'&&event.item){
      const it=event.item;
      if(['command_execution','mcp_tool_call','file_change','web_search'].includes(it.type)){
        const tName=it.type==='mcp_tool_call'&&it.tool?(it.server?`mcp:${it.server}/${it.tool}`:it.tool):it.type;
        const inLen=it.command?String(it.command).length:it.arguments?JSON.stringify(it.arguments).length:0;
        const outLen=it.aggregated_output?String(it.aggregated_output).length:it.result?JSON.stringify(it.result).length:0;
        const failed=it.type==='command_execution'?it.exit_code!==0:Boolean(it.error);
        recordToolStat(usage,tName,{calls:1,errors:failed?1:0,inputChars:inLen,outputChars:outLen});
      }
    }
  }
  if(!usage.turns)usage.turns=1;
  return {
    toolDiagnostics: events.filter(event=>event.type==='item.completed'&&event.item?.type==='command_execution'&&event.item.exit_code!==0).map(event=>event.item.aggregated_output||'').join('\n'),
    id: session || events.find(event => event.type === 'thread.started')?.thread_id,
    reply: events.filter(event => event.type === 'item.completed' && event.item?.type === 'agent_message')
      .map(event => event.item.text).filter(Boolean).at(-1),
    usage
  };
}

// agy가 성공(SUCCESS)이라고 했는데 본문이 비었을 때의 오류. 예전에는 CLI 원본 JSON을 그대로 방에 올렸다.
function emptyResponseError(provider,turns){
  const name={codex:'Codex',claude:'Claude Code',agy:'Antigravity'}[provider]||'CLI';
  return Object.assign(new Error(name+' · 빈 응답(턴 '+turns+'회, 원인 미상).'),{cliCode:'empty_response'});
}

function diagnoseCliFailure(provider,error,diagnostic){
  const name={codex:'Codex',claude:'Claude Code',agy:'Antigravity'}[provider]||'CLI';
  const detail=summarizeDiagnostic(diagnostic);
  const failure=(code,message,action)=>Object.assign(new Error(name+' · '+message+' '+action),{cliCode:code});
  if(provider==='claude'&&/git-bash|claude_code_git_bash_path|requires git.{0,12}bash|git for windows|bash\.exe.{0,30}(?:not found|missing)/i.test(diagnostic))
    return failure('git_bash_missing','Windows에서 Claude Code를 실행하려면 Git for Windows(Git Bash)가 필요해요.','터미널에서 winget install --id Git.Git --exact --accept-source-agreements --accept-package-agreements를 실행해 Git을 설치한 뒤 다시 시도하세요.');
  if(/app runtime provisioning service|failed to create unified exec process|appx.*provision/i.test(diagnostic))
    return failure('windows_runtime','Windows에서 작업 명령을 실행하는 환경이 시작되지 않았어요.','기존 데스크톱 대화를 연결하거나 독립 CLI 설치를 확인하세요.');
  // Antigravity sometimes stops every turn with just "Verification Required" until the Google account is
  // re-verified in the app; posting that bare text as a reply hid the cause (seq 6158).
  if(/verification required|verify (?:your|it'?s) (?:account|you)/i.test(diagnostic))
    return failure('auth_expired','계정 확인(Verification Required)이 필요해 응답하지 못했어요.',provider==='agy'?'Antigravity 앱이나 터미널의 agy를 열어 Google 계정 확인을 마친 뒤 다시 보내세요.':'CLI를 직접 열어 계정 확인을 마친 뒤 다시 보내세요.');
  if(/oauth.{0,35}(?:expired|refresh)|failed to authenticate|not logged in|please log in|authentication failed|not authenticated|login required|unauthorized|(?:http|status)\s*401\b|missing.{0,25}(?:api.?key|token|auth|credentials)/i.test(diagnostic))
    return failure('auth_expired','로그인이 만료됐거나 인증에 실패했어요.',provider==='claude'?'터미널에서 claude auth login을 실행한 뒤 다시 보내세요.':provider==='codex'?'터미널에서 codex login을 실행한 뒤 다시 보내세요.':'Antigravity를 열어 로그인한 뒤 다시 보내세요.');
  if(/rate limit|resource_exhausted|usage limit|quota exceeded|third-party quota reached|quota reached|hit your.{0,20}limit|5-hour limit|(?:http|status)\s*429/i.test(diagnostic)){
    const error=failure('usage_limit','요청 또는 사용량 한도에 걸렸어요.','한도 초기화 후 다시 시도하거나 사용 가능한 모델을 선택하세요.');
    const reset=diagnostic.match(/resets in\s+(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?/i);
    const seconds=reset?Number(reset[1]||0)*3600+Number(reset[2]||0)*60+Number(reset[3]||0):0;
    if(seconds>0)error.quotaResetAt=Date.now()+seconds*1000;
    return error;
  }
  if(/model.{0,100}(?:invalid|not available|not found|not supported)|invalid model/i.test(diagnostic))
    return failure('model_unavailable','선택한 모델을 사용할 수 없어요.','모델 목록에서 다른 모델을 선택하세요.');
  if(error?.code==='ENOENT')return failure('cli_missing','실행 파일이나 작업 폴더를 찾지 못했어요.','CLI를 설치하고 시작 화면에서 프로젝트를 다시 선택하세요.');
  if(['EACCES','EPERM'].includes(error?.code))return failure('access_denied','Windows가 CLI 실행을 차단했어요.','실행 파일과 프로젝트 폴더의 접근 권한을 확인하세요.');
  if(error?.killed||/timed out|timeout/i.test(diagnostic))
    return failure('timeout','제한 시간 안에 응답이 오지 않았어요'+(detail?' ('+detail+')':'')+'.','CLI에서 네트워크와 장시간 작업 여부를 확인한 뒤 다시 시도하세요.');
  if(provider==='codex'&&!process.env.OPENAI_API_KEY&&!fs.existsSync(path.join(os.homedir(),'.codex','auth.json')))
    return failure('auth_expired','로그인이 되어 있지 않거나 인증이 만료됐어요.','터미널에서 codex login을 실행한 뒤 다시 보내세요.');
  if(/econn|enotfound|tls handshake|network connection|unable to connect/i.test(diagnostic))
    return failure('network','CLI가 서비스에 연결하지 못했어요.','인터넷 연결을 확인한 뒤 다시 시도하세요.');
  if(/already has an active writer/i.test(diagnostic))
    return failure('active_writer','다른 Codex 창(데스크톱 앱 또는 터미널)이 이 대화를 열고 있어 잠겨 있어요.','Codex 앱에서 해당 대화를 닫거나 다른 대화로 이동한 뒤 다시 시도하세요.');
  if(/untrusted|trust this (?:project|folder)|workspace trust/i.test(diagnostic))
    return failure('project_trust','CLI가 프로젝트 신뢰 확인을 요청했어요.','터미널에서 같은 폴더를 열고 신뢰 여부를 확인하세요.');
  const suffix=typeof error?.code==='number'?' (종료 코드 '+error.code+')':'';
  return failure('unknown','CLI에서 완성된 응답을 받지 못했어요'+suffix+(detail?': '+detail:'')+'.','같은 프로젝트에서 CLI를 직접 열어 오류를 확인하세요.');
}

function findGitBash(){
  if(process.platform!=='win32')return null;
  if(process.env.CLAUDE_CODE_GIT_BASH_PATH&&fs.existsSync(process.env.CLAUDE_CODE_GIT_BASH_PATH))return process.env.CLAUDE_CODE_GIT_BASH_PATH;
  const bases=[process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA&&path.join(process.env.LOCALAPPDATA,'Programs')].filter(Boolean);
  for(const base of bases){
    for(const rel of [['Git','bin','bash.exe'],['Git','usr','bin','bash.exe']]){
      const candidate=path.join(base,...rel);
      if(fs.existsSync(candidate))return candidate;
    }
  }
  for(const dir of String(process.env.PATH||'').split(';').filter(Boolean)){
    if(fs.existsSync(path.join(dir,'git.exe'))){
      for(const rel of [['..','bin','bash.exe'],['..','usr','bin','bash.exe']]){
        const candidate=path.join(dir,...rel);
        if(fs.existsSync(candidate))return candidate;
      }
    }
  }
  return null;
}
const cliEnv=()=>{
  const env={...process.env,CLAUDE_AUTOCOMPACT_PCT_OVERRIDE:process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE||'50'};
  if(process.platform==='win32'&&(!env.CLAUDE_CODE_GIT_BASH_PATH||!fs.existsSync(env.CLAUDE_CODE_GIT_BASH_PATH))){
    const bash=findGitBash();
    if(bash)env.CLAUDE_CODE_GIT_BASH_PATH=bash;
    else delete env.CLAUDE_CODE_GIT_BASH_PATH;
  }
  if(env.HTTP_PROXY||env.HTTPS_PROXY||env.http_proxy||env.https_proxy){
    const np=env.NO_PROXY||env.no_proxy||'';
    if(!/(?:^|,)127\.0\.0\.1(?:,|$)/.test(np)){
      const next=np?np+',127.0.0.1,localhost':'127.0.0.1,localhost';
      env.NO_PROXY=next;
      env.no_proxy=next;
    }
  }
  return env;
};
const devCommands=['git status','git diff','git log','git show','git add','git commit','git branch','git fetch','git remote','git rev-parse','git ls-files','git blame','ls','pwd','cat','head','tail','wc','grep'];
const devLocalExtraCommands=['node','npm','npx','pytest','cargo test','cargo build','go test','go build','dotnet test','dotnet build'];
const devPowerShellCommands=['Get-ChildItem','Get-Content','Get-Location','Test-Path','Select-String','Measure-Object'];
// @arch 03#room-mcp-도구
// The Agent Room "room" MCP server is always allowed: it only acts on the agent's own room and turn.
const ROOM_TOOLS_ALLOW='mcp__room';
const ROOM_TOOL_NAMES=['ask_user','call_agent','delegate','revise_task','attach_user','release_user','finish','set_effort','rotate_session','compact_session','important','checklist','check_item','close_work','review_verdict','record_architecture','record_decision','read_room','search_messages','room_status'];
const isRoomToolTitle=title=>new RegExp('^(?:mcp_+room_+|room[/:._-]+)?(?:'+ROOM_TOOL_NAMES.join('|')+')\\b','i').test(String(title||'').trim());
// Codex reads extra MCP servers from -c overrides (TOML values), so no ~/.codex/config.toml entry is needed.
const codexRoomMcpArgs=options=>options.roomToolToken&&options.roomBridge?['-c','mcp_servers.room.command='+JSON.stringify(process.execPath),'-c','mcp_servers.room.args='+JSON.stringify([options.roomBridge,'room']),'-c','mcp_servers.room.env={AGENT_ROOM_TURN='+JSON.stringify(options.roomToolToken)+'}']:[];
const devAllowedTools=[...['Bash','PowerShell'].flatMap(tool=>devCommands.map(command=>tool+'('+command+':*)')),...devPowerShellCommands.map(command=>'PowerShell('+command+':*)'),'WebSearch','WebFetch'].join(',');
const devAllowedToolsExtended=[...['Bash','PowerShell'].flatMap(tool=>[...devCommands,...devLocalExtraCommands].map(command=>tool+'('+command+':*)')),...devPowerShellCommands.map(command=>'PowerShell('+command+':*)'),'WebSearch','WebFetch'].join(',');
function mergeLiveReplies(parts){
  const usable=parts.map(part=>String(part||'').trim()).filter(part=>part&&part!=='[[AGENT_ROOM_NO_REPLY]]');
  if(!usable.length)return '[[AGENT_ROOM_NO_REPLY]]';
  if(usable.length===1)return usable[0];
  const calls=new Set(), bodies=[];
  for(let part of usable){
    for(let call=part.match(/^\[\[CALL:([^\]\r\n]+)\]\]\s*/);call;call=part.match(/^\[\[CALL:([^\]\r\n]+)\]\]\s*/)){calls.add(call[0].trim());part=part.slice(call[0].length);}
    part=part.replace(/^\[\[TO:[^\]\r\n]+\]\]\s*/,'').trim();
    if(part)bodies.push(part);
  }
  return [...calls,bodies.join('\n\n')].join('\n');
}
function createProgressWriter(progressFile){
  if(!progressFile)return()=>{};
  let lastStep='', preview='', lastChunk='', lastAt=0, task='';
  const activity=[];
  const taskLine=/^\[\[WORK:[ \t]*([^\r\n]{1,120}?)\]\][ \t]*(?:\r?\n|$)/gm;
  const extractTask=text=>text.replace(taskLine,(_line,title)=>{if(title.trim())task=title.trim()+' 작업 중…';return '';});
  const cleanPreview=text=>String(text||'').replace(/^(?:\[\[(?:CALL|TO):[^\]\r\n]+\]\]\s*)+/,'').replace(/\[\[AGENT_ROOM_NO_REPLY\]\]/g,'').trim();
  const write=(step,chunk,delta=false)=>{
    let nextChunk='';
    if(delta&&chunk){
      preview=extractTask(cleanPreview((preview+String(chunk)).slice(-4000)));
      nextChunk=String(chunk);
    }else{
      const clean=chunk?cleanPreview(chunk):'';
      nextChunk=clean&&clean!=='[[AGENT_ROOM_NO_REPLY]]'&&clean!==lastChunk?clean:'';
      if(nextChunk){
        lastChunk=nextChunk;
        const output=extractTask(nextChunk);
        if(output)preview=(preview?preview+'\n\n'+output:output).slice(-4000);
      }
    }
    if(!step&&!nextChunk)return;
    const nextStep=step||lastStep||'작업 진행 중…';
    const now=Date.now();
    if(!nextChunk&&nextStep===lastStep&&now-lastAt<250)return;
    lastStep=nextStep; lastAt=now;
    try{fs.writeFileSync(progressFile,JSON.stringify({step:nextStep,task,preview,activity,updatedAt:now}));}catch{}
  };
  write.reset=()=>{
    preview='';
    try{fs.writeFileSync(progressFile,JSON.stringify({step:lastStep||'작업 진행 중…',task,preview,activity,updatedAt:Date.now()}));}catch{}
  };
  // @arch 03#진행-기록
  // Activity log behind the progress chip: what the CLI read, edited, ran and searched (last 40), not just one line.
  // Thinking is never recorded; command text/output is clipped and anything that looks like a secret is masked.
  write.activity=(entry,id=null,updateOnly=false)=>{
    if(!entry)return;
    const prev=id?activity.find(a=>a.id===id):null;
    if(prev){const {output,...rest}=entry;Object.assign(prev,rest,prev.kind==='cmd'&&output?{output}:{});}
    else if(updateOnly)return;
    else if(id)activity.push({...entry,id,at:Date.now()});
    else activity.push({...entry,at:Date.now()});
    while(activity.length>40)activity.shift();
    try{fs.writeFileSync(progressFile,JSON.stringify({step:lastStep||'작업 진행 중…',task,preview,activity,updatedAt:Date.now()}));}catch{}
  };
  return write;
}
const maskSecrets=text=>String(text||'').replace(/(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|\b[A-Fa-f0-9]{40,}\b|(?:Bearer|token|key|secret|password)[=: ]+["']?[^\s"']{8,})/gi,'•••');
const clipLine=(text,n)=>{const s=maskSecrets(String(text||'').replace(/\s+/g,' ').trim());return s.length>n?s.slice(0,n-1)+'…':s;};
const tailLines=(text,lines=4,n=400)=>{const s=maskSecrets(String(text||'')).trimEnd().split(/\r?\n/).slice(-lines).join('\n');return s.length>n?'…'+s.slice(-n):s;};
function toolActivity(name,input){
  const n=String(name||''), i=input||{};
  const file=i.file_path||i.path||i.notebook_path||i.TargetFile||i.AbsolutePath||'';
  if(/^(read|read_file|view_file|notebookread)$/i.test(n))return {kind:'read',label:path.basename(String(file))||n,detail:String(file)};
  if(/^(edit|multiedit|write|notebookedit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i.test(n)){
    const lines=s=>String(s||'').split(/\n/).length;
    const detail=i.old_string!=null?'-'+lines(i.old_string)+' / +'+lines(i.new_string)+'줄':i.content!=null?lines(i.content)+'줄 작성':Array.isArray(i.edits)?i.edits.length+'곳 수정':'';
    return {kind:'edit',label:path.basename(String(file))||n,detail:[String(file),detail].filter(Boolean).join(' · ')};
  }
  if(/^(bash|powershell|run_command|exec|shell)$/i.test(n))return {kind:'cmd',label:clipLine(i.command||i.CommandLine||i.cmd,160),detail:clipLine(i.description||'',120)};
  if(/^(grep|glob|search|grep_search|find_by_name|codebase_search)$/i.test(n))return {kind:'search',label:clipLine(i.pattern||i.query||i.Query||'',120),detail:clipLine(i.path||i.glob||i.SearchPath||'',120)};
  if(/^todowrite$/i.test(n)&&Array.isArray(i.todos)){
    const doing=i.todos.find(x=>x.status==='in_progress'), done=i.todos.filter(x=>x.status==='completed').length;
    return {kind:'todo',label:clipLine(doing?.activeForm||doing?.content||'할 일 정리',120),detail:done+'/'+i.todos.length+' 완료'};
  }
  if(/^(websearch|webfetch|search_web|read_url_content)$/i.test(n))return {kind:'web',label:clipLine(i.query||i.url||i.Url||'',160)};
  return {kind:'other',label:clipLine(n,80),detail:clipLine(JSON.stringify(i),160)};
}
// One stream event → activity entries ({entry,id}). Tool results update the tool's own entry (ok + short output tail).
function describeStreamActivity(event){
  const out=[];
  if(!event||typeof event!=='object')return out;
  if(event.type==='assistant'&&!event.parent_tool_use_id&&Array.isArray(event.message?.content)){
    for(const b of event.message.content)if(b?.type==='tool_use')out.push({entry:toolActivity(b.name,b.input),id:b.id||null});
  }else if(event.type==='user'&&!event.parent_tool_use_id&&Array.isArray(event.message?.content)){
    for(const b of event.message.content)if(b?.type==='tool_result'&&b.tool_use_id){
      const text=Array.isArray(b.content)?b.content.filter(c=>c?.type==='text').map(c=>c.text).join('\n'):typeof b.content==='string'?b.content:'';
      out.push({entry:{ok:!b.is_error,...(text?{output:tailLines(text)}:{})},id:b.tool_use_id,update:true});
    }
  }else if(event.type==='step_update'||event.event==='step_update'){
    const su=(event.event==='step_update'&&event.step_update&&typeof event.step_update==='object')?event.step_update:event;
    const name=su.tool_info?.name||su.tool_name;
    if(name)out.push({entry:toolActivity(name,su.tool_info?.parameters||su.tool_info?.input),id:su.step_index!=null?'agy-'+su.step_index:null});
  }
  return out;
}
function saveProviderLimits(provider,windows,status=null,updatedAt=Date.now()){
  if(!windows||typeof windows!=='object'||!Object.keys(windows).length)return false;
  const dir=path.join(__dirname,'local');
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,'limits-'+provider+'.json');
  try{
    fs.writeFileSync(file+'.tmp',JSON.stringify({provider,updatedAt,status,windows}));
    fs.renameSync(file+'.tmp',file);
    return true;
  }catch{return false;}
}
function saveClaudeLimits(info){
  saveProviderLimits('claude',info?.unifiedWindows,info?.status||null);
}
function refreshCodexLimits(){
  return new Promise(resolve=>{
    const [file,...prefix]=cliCommand('codex');
    // 사용량만 읽으므로 셸 스냅샷(시작 때 사용자 셸을 띄워 환경을 읽음)을 끈다. 콘솔 없이 뜬 app-server가 셸을 띄우면
    // 새 콘솔이 생겨 Windows Terminal 창이 잠깐 보일 수 있다(v1.0.86, 사용자 요청 seq 5934~5940).
    const child=spawn(file,[...prefix,'-c','features.shell_snapshot=false','app-server','--listen','stdio://'],{windowsHide:HIDE_CONSOLE,stdio:['pipe','pipe','ignore'],env:cliEnv()});
    let buf='', settled=false;
    const done=ok=>{if(settled)return;settled=true;clearTimeout(timer);try{child.kill();}catch{}resolve(ok);};
    const timer=setTimeout(()=>done(false),12000);
    const send=msg=>{try{child.stdin.write(JSON.stringify(msg)+'\n');}catch{done(false);}};
    child.on('error',()=>done(false));
    child.stdin.on('error',()=>done(false));
    child.on('exit',()=>done(false));
    child.stdout.on('data',chunk=>{
      buf+=chunk;
      for(let at=buf.indexOf('\n');at>=0;at=buf.indexOf('\n')){
        const line=buf.slice(0,at);buf=buf.slice(at+1);
        let msg;try{msg=JSON.parse(line);}catch{continue;}
        if(msg.id===1&&!msg.error){send({method:'initialized'});send({id:2,method:'account/rateLimits/read'});}
        else if(msg.id===2&&!msg.error){
          const buckets=msg.result?.rateLimitsByLimitId;
          const limit=buckets&&Object.keys(buckets).length?(buckets.codex||Object.values(buckets)[0]):msg.result?.rateLimits;
          const windows={};
          for(const key of ['primary','secondary']){
            const e=limit?.[key];
            if(typeof e?.usedPercent==='number'&&Number.isFinite(e.usedPercent)){
              const winKey=e.windowDurationMins===300?'five_hour':e.windowDurationMins===10080?'seven_day':key;
              windows[winKey]={utilization:Math.max(0,Math.min(1,e.usedPercent/100)),resetsAt:e.resetsAt??null};
            }
          }
          done(saveProviderLimits('codex',windows));
        }else if(msg.error)done(false);
      }
    });
    send({id:1,method:'initialize',params:{clientInfo:{name:'agent-room',version:appVersion}}});
  });
}
function importAgyUsageFile(usageFile){
  try{
    if(!usageFile||!fs.existsSync(usageFile))return false;
    const snap=JSON.parse(fs.readFileSync(usageFile,'utf8'));
    if(!Array.isArray(snap?.limits))return false;
    const windows={};
    for(const row of snap.limits){
      if(row?.disabled||/argon-wtu/i.test(row?.id||''))continue;
      if(typeof row?.remainingPercent==='number'&&Number.isFinite(row.remainingPercent)){
        windows[row.id||'quota']={utilization:Math.max(0,Math.min(1,(100-row.remainingPercent)/100)),resetsAt:row.resetsAt||null};
      }
    }
    const observed=Date.parse(snap.observedAt);
    return saveProviderLimits('agy',windows,null,Number.isFinite(observed)?observed:Date.now());
  }catch{return false;}
}
function refreshAgyLimits(spawnIfStale=true,force=false){
  const localUsage=path.join(__dirname,'local','agy-usage.json');
  const saved=cliSettings();
  const usageFile=process.env.AGENT_ROOM_AGY_USAGE_FILE||saved?.agyUsageFile||(fs.existsSync(localUsage)?localUsage:'');
  if(!usageFile)return Promise.resolve(false);
  const before=fs.existsSync(usageFile)?fs.statSync(usageFile).mtimeMs:0;
  if(!force&&before&&Date.now()-before<25*60*1000)return Promise.resolve(importAgyUsageFile(usageFile));
  if(!spawnIfStale)return Promise.resolve(before?importAgyUsageFile(usageFile):false);
  const [exe]=cliCommand('agy');
  if(!exe||!fs.existsSync(exe))return Promise.resolve(before?importAgyUsageFile(usageFile):false);
  return new Promise(resolve=>{
    // Windows: agy가 사용량을 쓰는 동안 내부에서 cmd.exe를 띄운다. Node의 windowsHide는 agy를 "콘솔 없이"(CREATE_NO_WINDOW) 시작해서,
    // 그 cmd.exe에 새 콘솔이 만들어지고 기본 터미널(Windows Terminal) 창이 약 40분마다 떴다. agy에 "숨긴 자기 콘솔"을 주면
    // cmd.exe가 그 콘솔을 물려받아 새 창이 생기지 않는다. Start-Process -WindowStyle Hidden이 그 방식이다(경로는 환경 변수로 넘겨 따옴표 문제를 피한다).
    let agyPid=0, child;
    if(process.platform==='win32'){
      child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command','(Start-Process -FilePath $env:AGENT_ROOM_AGY_EXE -WorkingDirectory $env:TEMP -WindowStyle Hidden -PassThru).Id'],
        {windowsHide:HIDE_CONSOLE,stdio:['ignore','pipe','ignore'],env:{...process.env,AGENT_ROOM_AGY_EXE:exe}});
      let out='';child.stdout.on('data',d=>{out+=d;});child.on('close',()=>{agyPid=Number(String(out).trim())||0;});
    }else{
      child=spawn(exe,[],{cwd:os.tmpdir(),windowsHide:HIDE_CONSOLE,stdio:'ignore',detached:false});
      agyPid=child.pid||0;
    }
    const started=Date.now();
    const timer=setInterval(()=>{
      const now=fs.existsSync(usageFile)?fs.statSync(usageFile).mtimeMs:0;
      if(now>before||Date.now()-started>25000){
        clearInterval(timer);
        if(agyPid)try{spawn('taskkill',['/PID',String(agyPid),'/T','/F'],{windowsHide:HIDE_CONSOLE,stdio:'ignore'});}catch{}
        resolve(now>before?importAgyUsageFile(usageFile):(before?importAgyUsageFile(usageFile):false));
      }
    },1000);
    child.on('error',()=>{clearInterval(timer);resolve(before?importAgyUsageFile(usageFile):false);});
  });
}
function cleanInterim(text){
  let clean=String(text||'').replace(/^(?:\[\[CALL:[^\]\r\n]+\]\]\s*)+/,'').trim();
  if(!clean||clean.includes('[[AGENT_ROOM_NO_REPLY]]')||/^\[\[(?:TO|HANDOFF_)/.test(clean))return '';
  // Guard against LLM repetition loops (e.g. hundreds of "~~~" or "---" lines).
  clean=clean.replace(/(?:\r?\n[ \t]*([~`\-=*_#.]{2,}|[^\r\n]{1,24})[ \t]*)(?:\r?\n[ \t]*\1[ \t]*){3,}/g,'').trim();
  return clean.slice(0,4000);
}
function toolLabel(name,input){
  const n=String(name||'');
  const rawPath=input?.file_path||input?.path||input?.Path||input?.TargetFile||'';
  const base=rawPath?path.basename(String(rawPath)):'';
  if(/^(read|read_file|view_file)$/i.test(n))return base?'파일 읽는 중: '+base:'파일 읽는 중…';
  if(/^(edit|write|edit_file|write_file|replace_file_content|multi_replace_file_content)$/i.test(n))return base?'파일 수정 중: '+base:'파일 수정 중…';
  if(/^(bash|powershell|run_command|exec)$/i.test(n))return '명령 실행 중…';
  if(/search|grep|find/i.test(n))return '코드 검색 중…';
  return n?n+' 실행 중…':'작업 진행 중…';
}
function describeStreamProgress(event){
  if(!event||typeof event!=='object')return null;
  if(event.type==='assistant'&&Array.isArray(event.message?.content)){
    let step='', text='';
    for(const b of event.message.content){
      if(b?.type==='tool_use')step=toolLabel(b.name,b.input);
      else if(b?.type==='thinking'&&!step)step='생각 중…';
      else if(b?.type==='text'&&b.text){text+=(text?'\n':'')+b.text;if(!step)step='답변 작성 중…';}
    }
    return step||text?{step,text}:null;
  }
  if(event.type==='step_update'||event.event==='step_update'){
    const su=(event.event==='step_update'&&event.step_update&&typeof event.step_update==='object')?event.step_update:event;
    const delta=typeof su.text_delta==='string'&&su.text_delta.length>0;
    const text=delta?su.text_delta:typeof su.text==='string'?su.text:typeof su.content==='string'?su.content:typeof su.response==='string'?su.response:'';
    const toolName=su.tool_info?.name||su.tool_name;
    if(toolName)return {step:toolLabel(toolName,su.tool_info?.parameters||su.tool_info?.input),text,delta};
    const st=String(su.step_type||'').toLowerCase();
    const step=st.includes('think')||st.includes('reason')?'생각 중…':st.includes('tool')||st.includes('command')?'도구 실행 중…':st.includes('resp')||st.includes('text')||st.includes('answer')?'답변 작성 중…':'작업 진행 중…';
    return {step,text,delta};
  }
  if(event.type==='item.started'||event.type==='item.completed'){
    const t=event.item?.type;
    const text=event.type==='item.completed'&&t==='agent_message'&&typeof event.item?.text==='string'?event.item.text:'';
    const step=t==='command_execution'?'명령 실행 중…':t==='file_change'?'파일 수정 중…':t==='reasoning'?'생각 중…':t==='agent_message'?'답변 작성 중…':'';
    return step||text?{step,text}:null;
  }
  // Claude re-emits system/init at the start of EVERY turn, even on a reused warm process (timing log: init ~40ms
  // after the request, then a median 3s / p90 9s of model thinking before the first tool or text). Labelling that
  // gap "세션 연결 중" made it look like a reconnect on every turn, so it is shown as thinking instead.
  if(event.type==='init'||event.event==='init'||(event.type==='system'&&(!event.subtype||event.subtype==='init')))return {step:'생각 중…',text:''};
  if(event.type==='system')return null;
  return null;
}
// A Claude session that is open in the user's own Claude Code window (A-6, 2026-12-10): resuming it here at the
// same time appends a second branch to the same file, so the room forgets what was said in the room and the window
// never sees it. Claude Code lists open sessions in ~/.claude/sessions/<pid>.json; only then the room
// resumes a copy (--fork-session) and keeps the new session ID, leaving the window's session untouched.
function claudeSessionOpenElsewhere(session){
  if(!session)return false;
  try{
    const dir=path.join(os.homedir(),'.claude','sessions');
    for(const name of fs.readdirSync(dir)){
      if(!/^\d+\.json$/.test(name))continue;
      let info;try{info=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));}catch{continue;}
      // Our own --print runs (and other scripted ones) register as entrypoint sdk-cli; a terminal or IDE window does not.
      if(info?.sessionId!==session||info.entrypoint==='sdk-cli'||!Number.isInteger(info.pid)||info.pid===process.pid)continue;
      try{process.kill(info.pid,0);return true;}catch(error){if(error.code==='EPERM')return true;}
    }
  }catch{}
  return false;
}
const claudeResumeArgs=session=>session?['--resume',session,...(claudeSessionOpenElsewhere(session)?['--fork-session']:[])]:[];
function buildStreamArgs(provider,session,model,effort,options={}){
  const permission=options.permission||'dev';
  if(provider==='claude'){
    const args=['--print','--output-format','stream-json','--input-format','stream-json','--verbose','--permission-mode',permission==='full'?'bypassPermissions':permission==='chat'?'plan':'acceptEdits',...claudeResumeArgs(session)];
    if(options.rank){
      const i=args.indexOf('--permission-mode');
      if(i>=0)args[i+1]='plan';
      args.push('--tools','','--no-session-persistence','--strict-mcp-config');
    }else{
      if(permission==='chat')args.push('--allowedTools','Read,Glob,Grep,WebSearch,WebFetch,'+ROOM_TOOLS_ALLOW);
      else if(permission==='dev'||permission==='dev_net')args.push('--allowedTools',(options.devLocalTools?devAllowedToolsExtended:devAllowedTools)+','+ROOM_TOOLS_ALLOW);
      else if(permission==='edit')args.push('--allowedTools',ROOM_TOOLS_ALLOW);
      // The config carries the room tools in every mode; the approval prompt only outside full mode.
      if(options.approvalConfig)args.push('--mcp-config',options.approvalConfig,...(permission!=='full'?['--permission-prompt-tool','mcp__agent-room-approval__permission_prompt']:[]));
    }
    if(model)args.push('--model',model);
    if(effort)args.push('--effort',effort);
    return args;
  }
  const agyPerm=(options.rank||permission==='chat')?['--mode','plan']:permission==='full'?['--dangerously-skip-permissions']:['--mode',permission==='edit'?'accept-edits':'auto'];
  const args=['--input-format','stream-json','--output-format','stream-json',...agyPerm,...(session?['--conversation',session]:[]),'--print-timeout','7200s'];
  if(model)args.push('--model',model);
  if(effort)args.push('--effort',effort);
  return args;
}
function formatLongTurnStatus(elapsedMs,idleMs,step){
  const mins=Math.max(1,Math.round(elapsedMs/60000));
  const idleSec=Math.max(0,Math.round(idleMs/1000));
  const idleText=idleSec<60?idleSec+'초 전':Math.floor(idleSec/60)+'분 전';
  return '⏱ 장시간 작업 진행 중 ('+mins+'분 경과 · 최근 활동 '+idleText+(step?' · 현재 단계: '+step:'')+')';
}
// When the PC sleeps, Date.now() jumps ahead while no timer runs. Counting that gap as silence nudged or killed
// turns the moment the PC woke up. A tick that comes much later than scheduled shifts the turn clocks by the gap.
function skipSleepGap(turn,now,checkMs,idleKey){
  const last=turn.lastTick||now;
  turn.lastTick=now;
  const gap=now-last-checkMs;
  if(gap<Math.max(60000,checkMs*4))return 0;
  turn.startedWall+=gap;turn[idleKey]+=gap;turn.lastStatusAt+=gap;
  if(turn.nudgeSentAt)turn.nudgeSentAt+=gap;
  return gap;
}
const IDLE_NUDGE_PROMPT='[Agent Room 무응답 점검] 15분 동안 응답이나 진행 이벤트가 없었습니다. 작업이 아직 진행 중이라면 현재 진행 상황을 짧은 중간출력으로 방에 알리고 작업을 계속 이어가세요. 5분 안에 응답이 없으면 이 턴이 자동 종료됩니다.';
// @arch 03#무응답-깨우기-및-시간-제한
// 15분 무응답이면 즉시 죽이지 않고 중간출력·작업 재개 지시를 한 번 보낸 뒤 추가 5분도 무응답일 때만 종료한다(seq 6609).
function createStreamHost(provider,file,prefix,args,project,session,persistent=false,onExit=null){
  const hostStarted=performance.now();
  const child=spawn(file,[...prefix,...args],{cwd:project,windowsHide:HIDE_CONSOLE,env:cliEnv()});
  let id=session, buffer='', stderr='', alive=true, turnsCompleted=0, active=null;
  let spawnedAt=null, attempts=0;
  child.once('spawn',()=>{spawnedAt=performance.now();});
  function trace(turn,phase){
    if(!turn.traceId||turn.tracePhases.has(phase))return;
    turn.tracePhases.add(phase);
    try{
      const log=path.join(__dirname,'local','claude-turn-timing.jsonl');
      if((fs.statSync(log,{throwIfNoEntry:false})?.size||0)>=1024*1024)fs.renameSync(log,log+'.1');
      fs.appendFileSync(log,JSON.stringify({
        at:new Date().toISOString(),turn:turn.traceId,phase,
        elapsedMs:Math.round(performance.now()-turn.startedAt),
        ...(phase==='request_sent'?{
          reusedProcess:turnsCompleted>0,resumeSession:turn.resumeSession,
          processAgeMs:Math.round(turn.startedAt-hostStarted),
          spawnMs:spawnedAt===null?null:Math.round(spawnedAt-hostStarted)
        }:{})
      })+'\n');
    }catch{}
  }
  const sendPayload=text=>{
    const payload=provider==='agy'
      ?{event:'user',message:{content:[{type:'text',text}]}}
      :{type:'user',message:{role:'user',content:[{type:'text',text}]}};
    child.stdin.write(JSON.stringify(payload)+'\n');
  };
  const finishTurn=turn=>{
    trace(turn,id&&turn.parts.length?'finished':'failed');
    clearInterval(turn.poller);clearInterval(turn.killer);
    for(const item of [turn.closingFile,turn.liveFile])if(item)fs.rmSync(item,{force:true});
    active=null;turnsCompleted++;
    if(id&&turn.parts.length){
      const finalUsage=provider==='agy'?applyAgyCumulativeDelta(id,turn.usage):turn.usage;
      turn.resolve({id,reply:mergeLiveReplies(turn.parts),usage:finalUsage});
    }
    else turn.reject(turn.emptyAgy?emptyResponseError(provider,turnsCompleted):diagnoseCliFailure(provider,{code:0},stderr+turn.failure));
  };
  const failTurn=(turn,err)=>{
    trace(turn,turn.timedOut?'timeout':'failed');
    clearInterval(turn.poller);clearInterval(turn.killer);
    for(const item of [turn.inboxFile,turn.closingFile,turn.liveFile])if(item)fs.rmSync(item,{force:true});
    active=null;
    turn.reject(err);
  };
  child.stdin.on('error',()=>{});
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-8000);});
  child.stdout.on('data',chunk=>{
    buffer+=chunk;
    for(let at=buffer.indexOf('\n');at>=0;at=buffer.indexOf('\n')){
      const line=buffer.slice(0,at);buffer=buffer.slice(at+1);
      let event;try{event=JSON.parse(line);}catch{continue;}
      const cid=event.conversation_id||event.session_id||event.result?.conversation_id||event.step_update?.conversation_id;
      if(cid)id=cid;
      if(provider==='claude'&&event.type==='rate_limit_event')saveClaudeLimits(event.rate_limit_info);
      const turn=active;
      if(!turn)continue;
      turn.lastEvent=Date.now();
      if(turn.nudgeSentAt)turn.nudgeSentAt=null;
      const kind=event.type||event.event;
      if(turn.done>0&&kind!=='result')turn.postResultEvent=true;
      if(turn.traceId){
        trace(turn,'first_event');
        if(kind==='init'||kind==='system'&&event.subtype==='init')trace(turn,'session_init');
        const streamed=kind==='stream_event'?event.event:null;
        const blocks=kind==='assistant'?event.message?.content:null;
        const block=streamed?.content_block;
        if(block?.type==='tool_use'||blocks?.some?.(item=>item?.type==='tool_use'))trace(turn,'first_tool');
        if(block?.type==='thinking'||blocks?.some?.(item=>item?.type==='thinking'))trace(turn,'first_thinking');
        if(streamed?.delta?.type==='text_delta'||blocks?.some?.(item=>item?.type==='text'&&item.text))trace(turn,'first_reply');
        if(kind==='result')trace(turn,'result');
      }
      const info=describeStreamProgress(event);
      if(info){if(info.step)turn.lastStep=info.step;turn.writeProgress(info.step,info.text,info.delta);}
      for(const a of describeStreamActivity(event))turn.writeProgress.activity?.(a.entry,a.id,Boolean(a.update));
      if(provider==='claude'&&event.type==='assistant'&&!event.parent_tool_use_id&&Array.isArray(event.message?.content)){
        for(const block of event.message.content){
          if(block?.type==='text'&&block.text){turn.flushInterim();turn.pendingInterim=block.text;}
          else if(block?.type==='tool_use'){
            turn.flushInterim();
            const tName=block.name||'tool';
            if(block.id)turn.toolNames.set(block.id,tName);
            const inLen=block.input?JSON.stringify(block.input).length:0;
            recordToolStat(turn.usage,tName,{calls:1,inputChars:inLen});
          }else if(block?.type==='thinking')turn.flushInterim();
        }
      }
      if(provider==='claude'&&event.type==='user'&&!event.parent_tool_use_id&&Array.isArray(event.message?.content)){
        for(const block of event.message.content){
          if(block?.type==='tool_result'&&block.tool_use_id){
            const tName=turn.toolNames.get(block.tool_use_id)||'tool';
            const outLen=typeof block.content==='string'?block.content.length:Array.isArray(block.content)?JSON.stringify(block.content).length:0;
            recordToolStat(turn.usage,tName,{errors:block.is_error?1:0,outputChars:outLen});
          }
        }
      }
      if(provider==='agy'&&(event.type==='step_update'||event.event==='step_update')){
        const su=(event.event==='step_update'&&event.step_update&&typeof event.step_update==='object')?event.step_update:event;
        const agyTool=su.tool_info?.name||su.tool_name;
        if(agyTool&&String(su.status||event.status||'').toUpperCase()==='DONE'){
          recordToolStat(turn.usage,agyTool,{calls:1,outputChars:su.tool_info?.output?String(su.tool_info.output).length:0});
        }
        const stepIdx=su.step_index??event.step_index??null;
        if(stepIdx!==null&&turn.agyStepIndex!==null&&stepIdx!==turn.agyStepIndex)turn.flushInterim();
        if(stepIdx!==null)turn.agyStepIndex=stepIdx;
        const st=String(su.step_type||'').toLowerCase();
        const isThink=st.includes('think')||st.includes('reason');
        const isTool=Boolean(su.tool_info?.name||su.tool_name||st.includes('tool')||st.includes('command'));
        if(info?.text&&!isThink){
          if(info.delta)turn.pendingInterim+=info.text;
          else{if(turn.pendingInterim&&info.text!==turn.pendingInterim&&!info.text.startsWith(turn.pendingInterim))turn.flushInterim();turn.pendingInterim=info.text;}
        }
        if(isThink||isTool)turn.flushInterim();
        if(String(su.status||event.status||'').toUpperCase()==='DONE'&&turn.pendingInterim)turn.flushInterim();
      }
      if(kind==='result')turn.pendingInterim='';
      if(kind==='error'||event.error)turn.failure+='\n'+(event.error?.message||event.error||event.message||'');
      if(kind==='result'){
        turn.done++;
        turn.postResultEvent=false;
        const res=(event.event==='result'&&event.result&&typeof event.result==='object')?event.result:event;
        if(provider==='agy'){turn.usage.turns=0;turn.usage.inputTokens=0;turn.usage.outputTokens=0;turn.usage.costUsd=0;turn.usage.cachedInputTokens=0;turn.usage.cacheCreationInputTokens=0;turn.usage.uncachedInputTokens=0;}
        sumUsage(turn.usage,res.usage||res.token_usage||{total_cost_usd:res.total_cost_usd},provider==='agy'?(res.num_turns||turn.done):1);
        if(res.total_cost_usd&&!res.usage?.total_cost_usd)turn.usage.costUsd+=Number(res.total_cost_usd)||0;
        const ok=res.status?(res.status==='SUCCESS'||res.status==='success'):!res.is_error;
        let reply=res.response??res.result;
        if(provider==='agy'&&ok&&typeof reply==='string'&&turn.flushedInterims.length){
          const trimmed=stripFlushedAgyInterims(reply,turn.flushedInterims);
          if(trimmed)reply=trimmed;
        }
        if(ok&&typeof reply==='string'&&!reply.trim()&&provider==='agy'){
          // 성공인데 본문이 비었다. 이미 보낸 중간 출력이 없으면 빈 응답으로 표시한다(runWarmTurn이 한 번 재시도).
          if(!turn.flushedInterims.length)turn.emptyAgy=true;
        }
        else if(ok&&typeof reply==='string')turn.parts.push(reply);
        else turn.failure+='\n'+(Array.isArray(res.errors)?res.errors.join('; '):'')+' '+(res.error||res.message||res.result||res.response||res.status||res.subtype||'');
        turn.poll();
      }
    }
  });
  child.once('error',error=>{
    alive=false;
    const turn=active;
    if(turn)failTurn(turn,Object.assign(diagnoseCliFailure(provider,error,stderr),{warmReused:turnsCompleted>0}));
    onExit?.();
  });
  child.once('close',code=>{
    alive=false;
    const turn=active;
    if(turn){
      if(!persistent&&id&&turn.parts.length)finishTurn(turn);
      else if(turn.emptyAgy&&!turn.timedOut)failTurn(turn,emptyResponseError(provider,turnsCompleted+1));
      else failTurn(turn,Object.assign(diagnoseCliFailure(provider,turn.timedOut?{killed:true}:{code},stderr+turn.failure),{warmReused:turnsCompleted>0}));
    }
    onExit?.();
  });
  return {
    get alive(){return alive;},
    get busy(){return Boolean(active);},
    get session(){return id;},
    get turnsCompleted(){return turnsCompleted;},
    close(){alive=false;try{child.stdin.end();}catch{}const t=setTimeout(()=>{try{child.kill();}catch{}},1500);t.unref?.();},
    runTurn(prompt,options={}){
      if(!alive||active)return Promise.reject(Object.assign(Error('Warm CLI unavailable.'),{warmReused:true}));
      return new Promise((resolve,reject)=>{
        const inboxFile=options.inboxFile||null, closingFile=inboxFile?inboxFile+'.closing':null, liveFile=inboxFile?inboxFile+'.live':null;
        const writeProgress=createProgressWriter(options.progressFile);
        writeProgress(turnsCompleted>0?'대기 세션에 전달 중…':'CLI 시작 중…');
        const turn={
          traceId:provider==='claude'&&options.progressFile?child.pid+':'+(++attempts):null,
          tracePhases:new Set(),startedAt:performance.now(),resumeSession:Boolean(id),
          sent:0,done:0,offset:0,parts:[],usage:{turns:0,inputTokens:0,outputTokens:0,costUsd:0},toolNames:new Map(),
          failure:'',pendingInterim:'',agyStepIndex:null,flushedInterims:[],lastEvent:Date.now(),startedWall:Date.now(),lastStatusAt:Date.now(),lastStep:'',nudgeSentAt:null,postResultEvent:false,timedOut:false,closing:false,
          inboxFile,closingFile,liveFile,writeProgress,resolve,reject,
          flushInterim(){
            const text=cleanInterim(turn.pendingInterim);
            turn.pendingInterim='';
            if(!text)return;
            turn.flushedInterims.push(text);
            writeProgress.activity?.({kind:'interim',label:clipLine(text,160)});
            if(options.onInterim)try{options.onInterim(text);writeProgress.reset?.();}catch{}
            if(options.interimFile)try{fs.appendFileSync(options.interimFile,JSON.stringify(text)+'\n');writeProgress.reset?.();}catch{}
          },
          pull(source){
            if(!source||!fs.existsSync(source))return;
            const data=fs.readFileSync(source);
            if(data.length<=turn.offset)return;
            const fresh=data.subarray(turn.offset), end=fresh.lastIndexOf(10);
            if(end<0)return;
            turn.offset+=end+1;
            for(const line of fresh.subarray(0,end).toString('utf8').split('\n'))if(line.trim()){
              const message=JSON.parse(line);
              // A streamed user message is otherwise queued behind a long-running Claude tool.
              // Interrupt the active turn first; the following message starts the replacement turn.
              if(provider==='claude'&&typeof message==='string'&&message.startsWith('[Agent Room live message, received while you are working]\nMessage from 나 in the room')){
                child.stdin.write(JSON.stringify({type:'control_request',request_id:require('node:crypto').randomUUID(),request:{subtype:'interrupt'}})+'\n');
              }
              turn.sent++;sendPayload(message);
            }
          },
          poll(){
            if(turn.closing||active!==turn)return;
            if(turn.done===0){
              try{turn.pull(inboxFile);}catch(error){if(error.code==='ENOENT'){turn.closing=true;if(persistent)finishTurn(turn);else child.stdin.end();return;}}
            }
            const staleMs=provider==='agy'?90000:(turn.parts.length?5000:90000);
            const stale=turn.done>0&&!turn.postResultEvent&&Date.now()-turn.lastEvent>staleMs;
            if(turn.done<turn.sent&&!stale)return;
            if(inboxFile&&turn.done===0){
              try{fs.renameSync(inboxFile,closingFile);}catch(error){if(error.code==='ENOENT'){turn.closing=true;if(persistent)finishTurn(turn);else child.stdin.end();}return;}
              try{turn.pull(closingFile);}catch{}
              if(turn.done<turn.sent&&!stale){try{fs.renameSync(closingFile,inboxFile);}catch{turn.closing=true;if(persistent)finishTurn(turn);else child.stdin.end();}return;}
            }
            turn.closing=true;
            if(persistent)finishTurn(turn);
            else{clearInterval(turn.poller);if(liveFile)fs.rmSync(liveFile,{force:true});child.stdin.end();}
          }
        };
        active=turn;
        turn.poller=setInterval(()=>turn.poll(),300);
        const idleLimitMs=Number(options.idleTimeoutMs)||15*60*1000;
        const idleGraceMs=Number(options.idleGraceMs)||5*60*1000;
        const statusEveryMs=Number(options.statusIntervalMs)||30*60*1000;
        const maxTurnMs=Number(options.maxTurnMs)||2*60*60*1000;
        const checkEveryMs=Math.max(50,Math.min(15000,Math.floor(Math.min(idleLimitMs,idleGraceMs)/3)));
        turn.killer=setInterval(()=>{
          if(turn.closing||active!==turn)return;
          skipSleepGap(turn,Date.now(),checkEveryMs,'lastEvent');
          const now=Date.now(), elapsed=now-turn.startedWall, idle=now-turn.lastEvent;
          if(elapsed>maxTurnMs){
            turn.timedOut=true;
            turn.failure+='\nTurn exceeded '+Math.round(maxTurnMs/60000)+' minute limit';
            clearInterval(turn.killer);
            child.kill();
            return;
          }
          if(turn.nudgeSentAt){
            if(now-turn.nudgeSentAt>=idleGraceMs){
              turn.timedOut=true;
              turn.failure+='\nStream turn timed out after '+Math.round(idleLimitMs/60000)+' minutes of inactivity + '+Math.round(idleGraceMs/60000)+'m wake-up grace';
              clearInterval(turn.killer);
              child.kill();
              return;
            }
          }else if(idle>=idleLimitMs){
            turn.nudgeSentAt=now;
            turn.writeProgress('15분 무응답 — 작업 재개 요청 중…');
            turn.sent++;
            try{sendPayload(IDLE_NUDGE_PROMPT);}catch{}
            return;
          }
          if(now-turn.lastStatusAt>=statusEveryMs){
            turn.lastStatusAt=now;
            let step=turn.lastStep;
            if(!step&&options.progressFile){try{step=JSON.parse(fs.readFileSync(options.progressFile,'utf8'))?.step||'';}catch{}}
            const msg=formatLongTurnStatus(elapsed,idle,step);
            if(options.onInterim)try{options.onInterim(msg);}catch{}
            else if(options.interimFile)try{fs.appendFileSync(options.interimFile,JSON.stringify(msg)+'\n');}catch{}
          }
        },checkEveryMs);
        turn.killer.unref?.();
        if(liveFile)fs.writeFileSync(liveFile,'1');
        turn.sent++;
        trace(turn,'request_sent');
        sendPayload(prompt);
      });
    }
  };
}
const ACP_STEER_LIMIT=5;
function createAcpHost(file,prefix,project,session,model,effort,options={},onExit=null){
  const child=spawn(file,[...prefix,'acp','--stdio'],{cwd:project,windowsHide:HIDE_CONSOLE,env:cliEnv()});
  let nextId=1, buf='', stderr='', alive=true, turnsCompleted=0, sessionId=session||null, active=null;
  const pending=new Map();
  const send=(msg)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
  const rpc=(method,params)=>new Promise((resolve,reject)=>{
    if(!alive)return reject(Error('ACP process closed.'));
    const id=nextId++;
    pending.set(id,{resolve,reject});
    send({id,method,params});
  });
  // ACP sessions take MCP servers directly (stdio: name, command, args, env as name/value pairs).
  const acpMcpServers=options.roomToolToken&&options.roomBridge?[{name:'room',command:process.execPath,args:[options.roomBridge,'room'],env:[{name:'AGENT_ROOM_TURN',value:options.roomToolToken}]}]:[];
  const ready=(async()=>{
    await rpc('initialize',{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false},clientInfo:{name:'agent-room',version:'0.2.40'}});
    send({method:'initialized',params:{}});
    let res=null;
    if(sessionId){
      try{res=await rpc('session/resume',{sessionId,cwd:project,mcpServers:acpMcpServers});}catch{sessionId=null;}
    }
    if(!res){
      res=await rpc('session/new',{cwd:project,mcpServers:acpMcpServers});
    }
    sessionId=res?.sessionId||sessionId;
    if(!sessionId)throw Error('ACP session initialization failed.');
    const permission=options.permission||'dev';
    const modeId=permission==='chat'?'plan':permission==='edit'?'accept-edits':'default';
    try{await rpc('session/set_mode',{sessionId,modeId});}
    catch(error){if(permission==='chat')throw Error('대화 모드(plan) 권한 적용에 실패해 실행을 중단했습니다: '+(error?.message||error));}
    if(model)try{await rpc('session/set_model',{sessionId,modelId:model});}catch{}
    return sessionId;
  })();
  ready.catch(()=>{});
  child.stdin.on('error',()=>{});
  child.stderr.on('data',c=>{stderr=(stderr+c).slice(-8000);});
  child.stdout.on('data',chunk=>{
    buf+=chunk;
    for(let at=buf.indexOf('\n');at>=0;at=buf.indexOf('\n')){
      const line=buf.slice(0,at).trim();buf=buf.slice(at+1);
      if(!line)continue;
      let msg;try{msg=JSON.parse(line);}catch{continue;}
      if(msg.id!==undefined&&!msg.method){
        const req=pending.get(msg.id);
        if(!req)continue;
        pending.delete(msg.id);
        if(msg.error)req.reject(Object.assign(Error(msg.error.message||'ACP error'),{acpCode:msg.error.code}));
        else req.resolve(msg.result);
        continue;
      }
      if(msg.method==='session/request_permission'&&msg.id!==undefined){
        if(active){active.lastActivity=Date.now();active.nudgeSentAt=null;}
        const p=msg.params||{}, tc=p.toolCall||{}, opts=Array.isArray(p.options)?p.options:[];
        // Room tools act only on this agent's own room and turn, so they never wait for the user.
        const handler=isRoomToolTitle(tc.title)||isRoomToolTitle(tc.rawInput?.name)?()=>'allow_once':active?.onApproval||options.onApproval;
        const waitingTurn=active;
        if(waitingTurn)waitingTurn.awaitingApproval=(waitingTurn.awaitingApproval||0)+1;
        Promise.resolve(handler?handler({tool:tc.title||tc.kind||'Tool',kind:tc.kind||'other',input:tc.rawInput||{},locations:tc.locations||[]}):'allow_once')
          .then(decision=>{
            const pick=decision==='allow_always'
              ?(opts.find(o=>o.kind==='allow_always')||opts.find(o=>o.kind==='allow_once'))
              :decision==='allow_once'
                ?(opts.find(o=>o.kind==='allow_once')||opts.find(o=>o.kind==='allow_always'))
                :opts.find(o=>o.kind==='reject_once'||o.kind==='reject_always');
            send({id:msg.id,result:{outcome:pick?{outcome:'selected',optionId:pick.optionId}:{outcome:'cancelled'}}});
          })
          .catch(()=>send({id:msg.id,result:{outcome:{outcome:'cancelled'}}}))
          .finally(()=>{if(waitingTurn){waitingTurn.awaitingApproval=Math.max(0,(waitingTurn.awaitingApproval||1)-1);waitingTurn.lastActivity=Date.now();}});
        continue;
      }
      if(msg.method==='session/update'&&active){
        active.lastActivity=Date.now();
        active.nudgeSentAt=null;
        const u=msg.params?.update||{};
        const kind=u.sessionUpdate||u.type||'';
        if(kind==='agent_thought_chunk'){
          if(active.pendingInterim)active.flushInterim();
          active.lastStep='생각 중…';
          active.writeProgress('생각 중…');
        }
        else if(kind==='agent_message_chunk'){
          const txt=u.content?.text||'';
          if(txt){
            if(active.needsGap&&active.text&&!/\n$/.test(active.text)&&!/^\n/.test(txt))active.text+='\n\n';
            active.needsGap=false;
            active.lastStep='답변 작성 중…';
            active.text+=txt;active.pendingInterim+=txt;active.writeProgress('답변 작성 중…',txt,true);
            active.scheduleInterimFlush();
          }
        }else if(kind==='tool_call'||kind==='tool_call_update'){
          if(active.text)active.needsGap=true;
          if(active.pendingInterim)active.flushInterim();
          const step=toolLabel(u.title||u.kind,u.rawInput);
          active.lastStep=step;
          active.writeProgress(step);
        }
      }
    }
  });
  const failAll=err=>{
    for(const req of pending.values())req.reject(err);
    pending.clear();
  };
  child.once('error',err=>{alive=false;failAll(Object.assign(diagnoseCliFailure('agy',err,stderr),{warmReused:turnsCompleted>0}));onExit?.();});
  child.once('close',code=>{alive=false;failAll(Object.assign(diagnoseCliFailure('agy',{code},stderr),{warmReused:turnsCompleted>0}));onExit?.();});
  return {
    get alive(){return alive;},
    get busy(){return Boolean(active);},
    get session(){return sessionId;},
    get turnsCompleted(){return turnsCompleted;},
    close(){alive=false;try{child.stdin.end();}catch{}const t=setTimeout(()=>{try{child.kill();}catch{}},1500);t.unref?.();},
    async runTurn(prompt,turnOpts={}){
      if(!alive||active)throw Object.assign(Error('Warm ACP unavailable.'),{warmReused:true});
      const writeProgress=createProgressWriter(turnOpts.progressFile);
      writeProgress(turnsCompleted>0?'대기 세션에 전달 중…':'CLI 시작 중…');
      await ready;
      const liveFile=turnOpts.inboxFile?turnOpts.inboxFile+'.live':null;
      const turn={
        text:'',pendingInterim:'',emittedInterim:false,lastActivity:Date.now(),startedWall:Date.now(),lastStatusAt:Date.now(),lastStep:'',nudgeSentAt:null,writeProgress,onApproval:turnOpts.onApproval,interimTimer:null,
        scheduleInterimFlush(){
          clearTimeout(turn.interimTimer);
          turn.interimTimer=setTimeout(()=>{if(active===turn&&turn.pendingInterim)turn.flushInterim();},1200);
          turn.interimTimer.unref?.();
        },
        flushInterim(){
          clearTimeout(turn.interimTimer);turn.interimTimer=null;
          const t=cleanInterim(turn.pendingInterim);
          turn.pendingInterim='';
          if(!t)return;
          turn.emittedInterim=true;
          writeProgress.activity?.({kind:'interim',label:clipLine(t,160)});
          if(turnOpts.onInterim)try{turnOpts.onInterim(t);writeProgress.reset?.();}catch{}
        }
      };
      active=turn;
      if(liveFile)try{fs.writeFileSync(liveFile,'1');}catch{}
      // @arch 03#작업-중-지시
      // Messages the hub pushes while this turn runs (deliverLive → inbox, one JSON string per line). ACP has no way to
      // add text to a running prompt, so the turn is paused with session/cancel and resumed in the same session with a
      // new prompt carrying the messages (seq 6402: Antigravity used to see them only after its whole answer finished).
      // Messages that arrive just as the answer ends are handed over the same way, so none are left for a second turn.
      const inboxFile=turnOpts.inboxFile||null;
      let inboxOffset=0;
      const readLive=()=>{
        if(!inboxFile)return [];
        let data;try{data=fs.readFileSync(inboxFile);}catch{return [];}
        if(data.length<=inboxOffset)return [];
        const fresh=data.subarray(inboxOffset), end=fresh.lastIndexOf(10);
        if(end<0)return [];
        inboxOffset+=end+1;
        const out=[];
        for(const line of fresh.subarray(0,end).toString('utf8').split('\n')){
          if(!line.trim())continue;
          try{const value=JSON.parse(line);const text=typeof value==='string'?value:String(value?.text||'');if(text)out.push(text);}catch{}
        }
        return out;
      };
      let watchdog, steerPoll, steerCount=0, triggerIdleNudge=null;
      try{
        const timeoutPromise=new Promise((_,reject)=>{
          const acpIdleLimitMs=Number(turnOpts.idleTimeoutMs)||15*60*1000;
          const acpIdleGraceMs=Number(turnOpts.idleGraceMs)||5*60*1000;
          const acpStatusEveryMs=Number(turnOpts.statusIntervalMs)||30*60*1000;
          const acpMaxTurnMs=Number(turnOpts.maxTurnMs)||2*60*60*1000;
          const acpCheckMs=Math.max(50,Math.min(15000,Math.floor(Math.min(acpIdleLimitMs,acpIdleGraceMs)/3)));
          watchdog=setInterval(()=>{
            if(turn.awaitingApproval>0){turn.lastActivity=Date.now();turn.nudgeSentAt=null;return;}
            skipSleepGap(turn,Date.now(),acpCheckMs,'lastActivity');
            const now=Date.now(), elapsed=now-turn.startedWall, idle=now-turn.lastActivity;
            if(elapsed>acpMaxTurnMs){
              clearInterval(watchdog);
              alive=false;
              try{child.kill();}catch{}
              reject(diagnoseCliFailure('agy',{killed:true},'ACP turn exceeded '+Math.round(acpMaxTurnMs/60000)+' minute limit'));
              return;
            }
            if(turn.nudgeSentAt){
              if(now-turn.nudgeSentAt>=acpIdleGraceMs){
                clearInterval(watchdog);
                alive=false;
                try{child.kill();}catch{}
                reject(diagnoseCliFailure('agy',{killed:true},'ACP turn timed out after '+Math.round(acpIdleLimitMs/60000)+' minutes of inactivity + '+Math.round(acpIdleGraceMs/60000)+'m wake-up grace'));
                return;
              }
            }else if(idle>=acpIdleLimitMs){
              turn.nudgeSentAt=now;
              turn.writeProgress('15분 무응답 — 작업 재개 요청 중…');
              triggerIdleNudge?.();
              return;
            }
            if(now-turn.lastStatusAt>=acpStatusEveryMs){
              turn.lastStatusAt=now;
              const msg=formatLongTurnStatus(elapsed,idle,turn.lastStep);
              if(turnOpts.onInterim)try{turnOpts.onInterim(msg);}catch{}
            }
          },acpCheckMs);
          watchdog.unref?.();
        });
        let promptText=prompt, res;
        for(;;){
          let steered=null, steerIsNudge=false;
          const promptPromise=rpc('session/prompt',{sessionId,prompt:[{type:'text',text:promptText}]})
            .catch(error=>{if(steered)return {stopReason:'cancelled'};throw error;});
          triggerIdleNudge=()=>{
            if(steered||turn.awaitingApproval>0)return;
            steered=[IDLE_NUDGE_PROMPT];
            steerIsNudge=true;
            send({method:'session/cancel',params:{sessionId}});
          };
          steerPoll=setInterval(()=>{
            if(steered||turn.awaitingApproval>0||steerCount>=ACP_STEER_LIMIT)return;
            const live=readLive();
            if(!live.length)return;
            steered=live;
            turn.writeProgress('새 지시 반영 중…');
            send({method:'session/cancel',params:{sessionId}});
          },1000);
          steerPoll.unref?.();
          try{res=await Promise.race([promptPromise,timeoutPromise]);}finally{clearInterval(steerPoll);triggerIdleNudge=null;}
          if(!steered&&steerCount<ACP_STEER_LIMIT){const late=readLive();if(late.length)steered=late;}
          if(!steered)break;
          if(turn.pendingInterim)turn.flushInterim();
          if(turn.text)turn.needsGap=true;
          if(steerIsNudge){
            promptText=IDLE_NUDGE_PROMPT;
          }else{
            steerCount++;
            turn.lastActivity=Date.now();
            promptText=steered.join('\n\n')+'\n\n[Agent Room] The message(s) above arrived while you were working, so your previous step was paused to show them to you now. Take them into account and continue the same task from where you stopped; do not start over. Your final reply should cover the original request and these messages together.';
          }
        }
        turnsCompleted++;
        const reply=(turn.emittedInterim?turn.pendingInterim.trim():turn.text.trim())||'[[AGENT_ROOM_NO_REPLY]]';
        if(/^\s*⚠?\s*(?:third-party quota reached|individual quota reached|quota reached)/i.test(reply))throw diagnoseCliFailure('agy',null,reply);
        return {id:sessionId,reply,usage:{turns:1,inputTokens:0,outputTokens:0,costUsd:0},stopReason:res?.stopReason};
      }catch(err){
        throw Object.assign(err.cliCode?err:diagnoseCliFailure('agy',err,stderr),{warmReused:turnsCompleted>0});
      }finally{
        clearTimeout(turn.interimTimer);
        clearInterval(watchdog);
        clearInterval(steerPoll);
        active=null;
        if(liveFile)fs.rmSync(liveFile,{force:true});
        if(turnOpts.inboxFile)fs.rmSync(turnOpts.inboxFile,{force:true});
      }
    }
  };
}
function runStreamLive(provider,file,prefix,args,project,prompt,session,inboxFile,progressFile,interimFile){
  const host=createStreamHost(provider,file,prefix,args,project,session,false);
  return host.runTurn(prompt,{inboxFile,progressFile,interimFile});
}
const warmPool=new Map();
const warmJudgePool=new Map();
const warmIdleMs=30*60*1000;
function invalidateWarm(participant){
  const entry=warmPool.get(participant);
  if(!entry)return;
  warmPool.delete(participant);
  clearTimeout(entry.idleTimer);
  entry.host.close();
  if(entry.cleanupApproval)try{entry.cleanupApproval();}catch{}
}
function cleanAgyEntry(entry){
  if(!entry||entry.provider!=='agy')return;
  const sid=entry.agySessionId||entry.host?.session;
  if(!sid)return;
  entry.agySessionId=null;
  cleanAgyJudgeSession(sid);
}
function invalidateWarmJudge(room){
  // 같은 방의 보조 판정 호스트(턴 완료 판정, room+'#aux')도 함께 닫는다.
  for(const key of [room,room+'#aux']){
    const entry=warmJudgePool.get(key);
    if(!entry)continue;
    warmJudgePool.delete(key);
    clearTimeout(entry.idleTimer);
    cleanAgyEntry(entry);
    entry.host.close();
  }
}
function dropJudgeHost(key){
  const entry=warmJudgePool.get(key);
  if(!entry)return;
  warmJudgePool.delete(key);
  clearTimeout(entry.idleTimer);
  cleanAgyEntry(entry);
  entry.host.close();
}
function closeAllWarm(){
  for(const participant of [...warmPool.keys()])invalidateWarm(participant);
  for(const room of [...warmJudgePool.keys()])invalidateWarmJudge(room);
}
// 순위 판정은 도구가 필요 없다. Codex CLI가 기본으로 붙이는 도구·플러그인·메모리·스킬·기본 지침(약 15k 토큰)을 꺼서
// 판정 입력을 줄인다(측정: 약 25k → 10k). 지침 파일 내용은 고정이라 판정마다 앞부분이 같아 서비스 캐시에도 유리하다.
// Codex CLI 26.1218+에서 제거된 -c 키(include_apply_patch_tool, tools.view_image, features.skills)는 CLI가 즉시 종료 코드 1로 거절하므로 넣지 않는다.
const codexJudgeFeaturesOff=['plugins','apps','shell_tool','memories','multi_agent','sleep_tool','goals','unified_exec','code_mode_host','skill_search','hooks','image_generation','guardian_approval','browser_use','computer_use','in_app_browser','tool_suggest','view_image','shell_snapshot'];
function codexJudgeConfig(){
  const file=path.join(__dirname,'local','judge-instructions.md');
  try{if(!fs.existsSync(file)){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'You are a routing judge for a multi-agent chat room. Do not use tools. Output only the JSON the request asks for.\n');}}catch{return [];}
  const out=['-c','mcp_servers={}','-c','tools.web_search=false','-c','memories.use_memories=false','-c','model_instructions_file='+JSON.stringify(file.split(path.sep).join('/'))];
  for(const f of codexJudgeFeaturesOff)out.push('-c','features.'+f+'=false');
  return out;
}
let judgeHostFactory=null; // 테스트 전용: 모의 호스트를 끼워 넣는다(judge-reuse-test.cjs).
function ensureWarmJudge(room,project,provider='codex',model=null,effort=null,rulesKey){
  if(module.exports.runCodex!==runCodex||!project||!fs.existsSync(project))return null;
  // rulesKey(방별 판정 규칙 해시)가 바뀌면 호스트를 새로 만들어 스레드에 쌓인 옛 규칙을 버린다.
  // rulesKey를 모르는 호출(시작 때 예열 prewarmJudge)은 비교하지 않는다. 예전에는 이 호출이 키 불일치로 호스트를 부쉈다.
  const cfgKey=JSON.stringify([project,provider,model||'',effort||'']);
  let entry=warmJudgePool.get(room);
  if(entry&&(!entry.host.alive||entry.cfgKey!==cfgKey||(rulesKey!==undefined&&entry.rulesKey!==undefined&&entry.rulesKey!==rulesKey))){
    const dead=entry;
    warmJudgePool.delete(room);clearTimeout(dead.idleTimer);cleanAgyEntry(dead);dead.host.close();
    entry=null;
  }
  if(entry&&rulesKey!==undefined&&entry.rulesKey===undefined)entry.rulesKey=rulesKey;
  if(!entry&&judgeHostFactory){
    const onClosedMock=()=>{const cur=warmJudgePool.get(room);if(cur&&cur.host===mock){warmJudgePool.delete(room);clearTimeout(cur.idleTimer);cleanAgyEntry(cur);}};
    const mock=judgeHostFactory({room,provider,model,effort,onClosed:onClosedMock});
    entry={host:mock,provider,agySessionId:null,cfgKey,rulesKey,idleTimer:null};
    warmJudgePool.set(room,entry);
  }
  if(!entry){
    const [file,...prefix]=cliCommand(provider);
    if(!file||!fs.existsSync(file))return null;
    const onClosed=()=>{
      const cur=warmJudgePool.get(room);
      if(cur&&cur.host===host){
        warmJudgePool.delete(room);
        clearTimeout(cur.idleTimer);
        cleanAgyEntry(cur);
      }
    };
    let host;
    if(provider==='codex'){
      const args=[...prefix,'-c','sandbox_mode="read-only"',...codexJudgeConfig()];
      if(process.platform==='win32'&&(process.env.AGENT_ROOM_CODEX_SANDBOX||cliSettings().codexSandbox)==='mxc')args.push('-c','windows.sandbox="mxc"');
      host=require('./codex-app-server.cjs').createWarmJudgeHost({file,args,project,env:cliEnv(),model,effort,onClosed});
    }else if(provider==='claude'||provider==='agy'){
      host=createStreamHost(provider,file,prefix,buildStreamArgs(provider,null,model,effort,{rank:true}),project,null,true,onClosed);
    }else return null;
    entry={host,provider,agySessionId:null,cfgKey,rulesKey,idleTimer:null};
    warmJudgePool.set(room,entry);
  }
  clearTimeout(entry.idleTimer);
  entry.idleTimer=setTimeout(()=>dropJudgeHost(room),warmIdleMs);
  entry.idleTimer.unref?.();
  return entry;
}
function prewarmJudge(room,project,provider='codex',model=null,effort=null){
  try{ensureWarmJudge(room,project,provider,model,effort);}catch{}
}
const JUDGE_MAX_TURNS_ON_THREAD=30,JUDGE_MAX_INPUT_TOKENS=40000;
// 마지막 판정 뒤 이 시간이 지나면 서비스 캐시가 식었다고 보고 새 대화에 전체 입력을 보낸다(실측은 docs 03 '판정 세션 이어 쓰기').
// 실측(docs 03): Codex는 10분, Claude Haiku는 6분 간격에서도 캐시가 유지됐다. 측정한 범위까지만 이어 쓴다.
let JUDGE_MAX_GAP_MS=null; // 테스트용 덮어쓰기. null이면 회사별 기본값
const judgeGapMs=provider=>JUDGE_MAX_GAP_MS??(provider==='codex'?10*60*1000:6*60*1000);
// Claude 판정도 같은 대화(stream host)에 새 메시지만 이어 보낼지. 실측 결과로 정한다.
let JUDGE_CLAUDE_REUSE=true;
let agyJudgeCleaner=null;
let agyJudgeCleanupReporter=null;
function reportAgyJudgeCleanupFailure(sessionId,error){
  const code=error?.code||error?.cliCode||'-';
  const detail=String(error?.message||error||'cleanup failed').replace(/[\r\n]+/g,' ').slice(0,180);
  if(agyJudgeCleanupReporter){try{agyJudgeCleanupReporter({sessionId,code,message:detail});}catch{}return;}
  const line=new Date().toISOString()+' agy cleanup session '+String(sessionId).slice(0,100)+' '+code+' '+detail+String.fromCharCode(10);
  try{fs.appendFileSync(path.join(__dirname,'local','judge-errors.log'),line);}catch{}
}
function cleanAgyJudgeSession(sessionId){
  if(!sessionId||typeof sessionId!=='string')return;
  if(agyJudgeCleaner){try{const result=agyJudgeCleaner(sessionId);if(result===false)reportAgyJudgeCleanupFailure(sessionId,Error('Injected cleaner returned false'));}catch(error){reportAgyJudgeCleanupFailure(sessionId,error);}return;}
  try{
    const [file,...prefix]=cliCommand('agy');
    if(!file||!fs.existsSync(file)){reportAgyJudgeCleanupFailure(sessionId,Object.assign(Error('agy executable not found for session cleanup'),{code:'ENOENT'}));return;}
    const child=execFile(file,[...prefix,'conversations','clean','--yes',sessionId],{windowsHide:HIDE_CONSOLE,timeout:15000,shell:/\.(cmd|bat)$/i.test(file)},error=>{if(error)reportAgyJudgeCleanupFailure(sessionId,error);});
    child.unref?.();
  }catch(error){reportAgyJudgeCleanupFailure(sessionId,error);}
}
// opts.deltaPrompt: 같은 대화에 이어 보낼 짧은 입력(새 메시지만). 대기 호스트가 대화를 갖고 있고 너무 길거나 오래되지 않았을 때만 쓴다.
// opts.rulesKey: 방별 규칙 해시(바뀌면 호스트를 새로 만든다). opts.forceFull: 새 대화에 전체 입력을 보낸다.
async function runWarmJudge(room,project,prompt,provider='codex',model=null,effort=null,opts={}){
  if(module.exports.runCodex!==runCodex){
    return module.exports.runCodex(project,prompt,null,provider,model,effort,{rank:true});
  }
  const reusable=provider==='codex'||(provider==='claude'&&JUDGE_CLAUDE_REUSE)||provider==='agy';
  let entry=ensureWarmJudge(room,project,provider,model,effort,opts.rulesKey);
  if(entry&&entry.host.alive&&!entry.host.busy){
    try{
      let host=entry.host;
      const hasThread=provider==='codex'?Boolean(host.threadId):host.turnsCompleted>0;
      const turns=entry.turns||0, lastInput=entry.lastInput||0, age=Date.now()-(entry.lastAt||0);
      const canDelta=reusable&&!opts.forceFull&&typeof opts.deltaPrompt==='string'&&Boolean(opts.deltaPrompt)&&hasThread
        &&turns<JUDGE_MAX_TURNS_ON_THREAD&&lastInput<JUDGE_MAX_INPUT_TOKENS&&age<judgeGapMs(provider);
      // Claude/agy 호스트는 한 대화를 계속 쌓으므로, 전체 입력을 보낼 때 이미 쓴 호스트면 새로 띄운다.
      if(!canDelta&&provider!=='codex'&&hasThread){
        dropJudgeHost(room);
        entry=ensureWarmJudge(room,project,provider,model,effort,opts.rulesKey);
        if(!entry||!entry.host.alive)throw Error('Judge host unavailable.');
        host=entry.host;
      }
      const result=await host.runTurn(canDelta?opts.deltaPrompt:prompt,{rank:true,reuse:canDelta});
      if(provider==='agy'&&result?.id)entry.agySessionId=result.id;
      entry.turns=canDelta?turns+1:1;
      entry.lastInput=result.usage?.inputTokens||0;
      entry.lastAt=Date.now();
      if(provider!=='codex'&&!reusable){
        if(provider==='agy'&&result?.id)cleanAgyJudgeSession(result.id);
        // 이어 쓰지 않는 구성: 쓴 호스트를 버리고 깨끗한 예비를 띄운다.
        dropJudgeHost(room);
        setImmediate(()=>prewarmJudge(room,project,provider,model,effort));
        return {...result,mode:'full'};
      }
      if(entry.host.alive){
        clearTimeout(entry.idleTimer);
        entry.idleTimer=setTimeout(()=>dropJudgeHost(room),warmIdleMs);
        entry.idleTimer.unref?.();
      }
      return {...result,mode:canDelta?'delta':'full'};
    }catch(err){
      dropJudgeHost(room);
      const diagnosed=err?.cliCode?err:diagnoseCliFailure(provider,{},String(err?.message||err||''));
      if(diagnosed.cliCode==='usage_limit')throw diagnosed;
    }
  }
  return {...(await module.exports.runCodex(project,prompt,null,provider,model,effort,{rank:true})),mode:'exec'};
}
async function runWarmTurn(participant,project,prompt,session,provider,model=null,effort=null,options={}){
  if((provider!=='claude'&&provider!=='agy')||options.rank)return runCodex(project,prompt,session,provider,model,effort,options);
  const useAcp=provider==='agy'&&(options.permission||'dev')!=='full'&&typeof options.onApproval==='function';
  const cfgKey=JSON.stringify([project,provider,model||'',effort||'',options.permission||'dev',options.devLocalTools?'ext':'std',useAcp?'acp':'stream']);
  let entry=warmPool.get(participant);
  if(entry&&(!entry.host.alive||entry.host.busy||entry.cfgKey!==cfgKey||(session&&entry.host.session&&entry.host.session!==session))){
    invalidateWarm(participant);
    entry=null;
    if(options.renewApproval)options={...options,...options.renewApproval()};
  }
  if(!entry){
    const [file,...prefix]=cliCommand(provider);
    const onClosed=()=>{
      const cur=warmPool.get(participant);
      if(cur&&cur.host===host){
        warmPool.delete(participant);
        clearTimeout(cur.idleTimer);
        if(cur.cleanupApproval)try{cur.cleanupApproval();}catch{}
      }
    };
    const host=useAcp
      ?createAcpHost(file,prefix,project,session,model,effort,options,onClosed)
      :createStreamHost(provider,file,prefix,buildStreamArgs(provider,session,model,effort,options),project,session,true,onClosed);
    entry={host,cfgKey,idleTimer:null,cleanupApproval:options.cleanupApproval||null};
    warmPool.set(participant,entry);
  }
  clearTimeout(entry.idleTimer);
  try{
    const result=rejectVerificationReply(provider,await entry.host.runTurn(prompt,options));
    if(entry.host.alive){
      entry.idleTimer=setTimeout(()=>invalidateWarm(participant),warmIdleMs);
      entry.idleTimer.unref?.();
    }
    return result;
  }catch(error){
    const wasReused=Boolean(error?.warmReused);
    invalidateWarm(participant);
    // 빈 응답은 새 호스트로 한 번 더 보낸다. 두 번째도 비면 '턴 2회' 오류를 올린다.
    if(error?.cliCode==='empty_response'){
      if(!options.emptyRetried)return runWarmTurn(participant,project,prompt,session,provider,model,effort,{...options,emptyRetried:true});
      throw emptyResponseError(provider,2);
    }
    if(wasReused){
      if(!options.renewApproval)return runCodex(project,prompt,session,provider,model,effort,options);
      const approval=options.renewApproval();
      try{return await runCodex(project,prompt,session,provider,model,effort,{...options,...approval});}
      finally{approval.cleanupApproval();}
    }
    throw error;
  }
}
// A turn whose whole reply is the CLI's "Verification Required" notice is an account problem, not an answer.
function rejectVerificationReply(provider,result){
  if(/^W*verification requiredW*$/i.test(String(result?.reply||'').trim()))throw diagnoseCliFailure(provider,null,'Verification Required');
  return result;
}
// 빈 응답(agy)은 한 번 더 보낸다. 두 번째도 비면 '턴 2회' 오류로 바꾼다.
async function runCodex(project, prompt, session, provider='codex', model=null, effort=null, options={}) {
  try{return rejectVerificationReply(provider,await runCodexOnce(project,prompt,session,provider,model,effort,options));}
  catch(error){
    if(error?.cliCode!=='empty_response')throw error;
    try{return await runCodexOnce(project,prompt,session,provider,model,effort,options);}
    catch(second){throw second?.cliCode==='empty_response'?emptyResponseError(provider,2):second;}
  }
}
async function runCodexOnce(project, prompt, session, provider='codex',model=null,effort=null,options={}) {
  const claude=provider==='claude';
  const agy=provider==='agy';
  const name=agy?'Antigravity':claude?'Claude Code':'Codex';
  const [file,...prefix]=cliCommand(provider);
  const codexArgs=session?['exec','resume','--json','--skip-git-repo-check',session,'-']:['exec','--json','--skip-git-repo-check','-'];
  if(!options.rank&&provider==='codex')codexArgs.unshift(...codexRoomMcpArgs(options));
  if(provider==='codex'&&process.platform==='win32'&&(process.env.AGENT_ROOM_CODEX_SANDBOX||cliSettings().codexSandbox)==='mxc')codexArgs.unshift('-c','windows.sandbox="mxc"');
  const permission=options.permission||'dev';
  // `codex exec resume` rejects --sandbox ("unexpected argument"), so resumed read-only turns use a config override.
  if(options.rank||permission==='chat'){if(session)codexArgs.unshift('-c','sandbox_mode="read-only"');else codexArgs.splice(-1,0,'--sandbox','read-only');}
  if(options.rank&&provider==='codex'){
    if(session)throw Error('Codex judge fallback requires a new non-persistent session.');
    codexArgs.unshift(...codexJudgeConfig());
    codexArgs.splice(-1,0,'--ephemeral');
  }
  // Resumed dev turns must restore write access explicitly; the thread otherwise keeps a prior read-only mode.
  else if(session&&provider==='codex')codexArgs.unshift('-c','sandbox_mode='+JSON.stringify(permission==='full'||permission==='dev_net'?'danger-full-access':'workspace-write'));
  const claudeArgs=['--print','--output-format','json','--permission-mode',(options.rank||permission==='chat')?'plan':permission==='full'?'bypassPermissions':'acceptEdits',...claudeResumeArgs(session)];
  if(options.rank)claudeArgs.push('--tools','','--no-session-persistence','--strict-mcp-config');
  else{
    if(permission==='chat')claudeArgs.push('--allowedTools','Read,Glob,Grep,WebSearch,WebFetch,'+ROOM_TOOLS_ALLOW);
    else if(permission==='dev'||permission==='dev_net')claudeArgs.push('--allowedTools',(options.devLocalTools?devAllowedToolsExtended:devAllowedTools)+','+ROOM_TOOLS_ALLOW);
    else if(permission==='edit')claudeArgs.push('--allowedTools',ROOM_TOOLS_ALLOW);
    if(options.approvalConfig)claudeArgs.push('--mcp-config',options.approvalConfig,...(permission!=='full'?['--permission-prompt-tool','mcp__agent-room-approval__permission_prompt']:[]));
  }
  const agyPerm=(options.rank||permission==='chat')?['--mode','plan']:permission==='full'?['--dangerously-skip-permissions']:['--mode',permission==='edit'?'accept-edits':'auto'];
  const agyArgs=['-p',prompt,'--output-format','json',...agyPerm,...(session?['--conversation',session]:[]),'--print-timeout',options.rank?'24s':'285s'];
  if(model){codexArgs.splice(-1,0,'--model',model);claudeArgs.push('--model',model);agyArgs.push('--model',model);}
  if(effort){
    codexArgs.splice(-1,0,'-c','model_reasoning_effort='+JSON.stringify(effort));
    claudeArgs.push('--effort',effort);
    agyArgs.push('--effort',effort);
  }
  if(claude&&!options.rank&&options.inboxFile){
    claudeArgs[2]='stream-json';
    claudeArgs.push('--input-format','stream-json','--verbose');
    return runStreamLive('claude',file,prefix,claudeArgs,project,prompt,session,options.inboxFile,options.progressFile,options.interimFile);
  }
  if(agy&&!options.rank&&options.inboxFile){
    const liveArgs=['--input-format','stream-json','--output-format','stream-json',...agyPerm,...(session?['--conversation',session]:[]),'--print-timeout','7200s'];
    if(model)liveArgs.push('--model',model);
    if(effort)liveArgs.push('--effort',effort);
    return runStreamLive('agy',file,prefix,liveArgs,project,prompt,session,options.inboxFile,options.progressFile,options.interimFile);
  }
  const writeProgress=createProgressWriter(options.progressFile);
  const createCodexInterim=(interimFile,progress)=>{
    let pending='',last='';
    const flush=()=>{
      if(!interimFile||!pending)return;
      const clean=cleanInterim(pending);
      const raw=pending.trim();
      pending='';
      if(!clean)return;
      last=raw;
      try{fs.appendFileSync(interimFile,JSON.stringify(clean)+'\n');progress?.reset?.();}catch{}
    };
    const onDelta=delta=>{
      if(typeof delta==='string'&&delta)progress?.('답변 작성 중…',delta,true);
    };
    const onItem=(phase,type,text)=>{
      if(!interimFile)return;
      if(phase==='completed'&&type==='agent_message'&&text){
        if(pending)flush();
        pending=text;
      }else if((phase==='started'||phase==='completed')&&type&&type!=='agent_message'){
        flush();
      }
    };
    const isDuplicate=reply=>Boolean(last&&typeof reply==='string'&&reply.trim()===last);
    const dispose=()=>{pending='';};
    return {onDelta,onItem,isDuplicate,dispose};
  };
  if(provider==='codex'&&!options.rank&&options.inboxFile){
    const args=[...prefix];
    if(codexArgs[0]==='-c')args.push(...codexArgs.slice(0,2));
    const appSandbox=permission==='chat'?'read-only':permission==='full'||permission==='dev_net'?'danger-full-access':'workspace-write';
    args.push('-c','sandbox_mode='+JSON.stringify(appSandbox),'-c','approval_policy="never"',...codexRoomMcpArgs(options));
    const interim=createCodexInterim(options.interimFile,writeProgress);
    try{
      const result=await require('./codex-app-server.cjs').runAppServer({
        file,args,project,env:cliEnv(),session,prompt,model,effort,inbox:options.inboxFile,sandbox:appSandbox,approvalPolicy:'never',
        onItem(method,item){
          if(method==='item/agentMessage/delta'&&item?.delta){
            interim.onDelta(item.delta);
            return;
          }
          const type=item.type.replace(/[A-Z]/g,letter=>'_'+letter.toLowerCase());
          const progress=describeStreamProgress({type:method.replace('/','.'),item:{...item,type}});
          if(progress)writeProgress(progress.step,progress.text);
          const phase=method==='item/completed'?'completed':method==='item/started'?'started':'';
          interim.onItem(phase,type,item.text);
        }
      });
      interim.dispose();
      if(interim.isDuplicate(result.reply))result.reply='[[AGENT_ROOM_NO_REPLY]]';
      return result;
    }catch(error){
      interim.dispose();
      if(!error.beforeTurn)throw diagnoseCliFailure(provider,error,String(error.message));
    }
  }
  writeProgress('CLI 실행 중…');
  return new Promise((resolve,reject)=>{
    const interim=provider==='codex'?createCodexInterim(options.interimFile,writeProgress):null;
    const child=execFile(file,[...prefix,...(agy?agyArgs:claude?claudeArgs:codexArgs)],{
      cwd:project,windowsHide:HIDE_CONSOLE,env:cliEnv(),timeout:options.rank?25000:agy?900000:1800000,maxBuffer:8*1024*1024
    },(error,stdout,stderr)=>{
      let result;
      try {
        if(agy){
          const response=JSON.parse(stdout);
          const usage={turns:0,inputTokens:0,outputTokens:0,costUsd:0};
          sumUsage(usage,response.usage||response.token_usage||{total_cost_usd:response.total_cost_usd},1);
          if(response.status==='SUCCESS'||response.status==='success')result={id:response.conversation_id,reply:response.response,usage};
        }else if(claude){
          const response=JSON.parse(stdout);
          const usage={turns:0,inputTokens:0,outputTokens:0,costUsd:0};
          sumUsage(usage,response.usage||{total_cost_usd:response.total_cost_usd},1);
          if(response.total_cost_usd&&!response.usage?.total_cost_usd)usage.costUsd+=Number(response.total_cost_usd)||0;
          if(!response.is_error)result={id:response.session_id,reply:response.result,usage};
        }else{
          interim?.dispose();
          result=parseCodex(stdout,session);
          if(interim?.isDuplicate(result?.reply)){
            result.reply='[[AGENT_ROOM_NO_REPLY]]';
          }
        }
      }catch{}
      const diagnostic=(stderr||'')+'\n'+stdout;
      // agy가 SUCCESS인데 본문이 비었으면 원본 JSON을 방에 올리지 않고 빈 응답 오류로 바꾼다(runCodex가 한 번 재시도).
      if(agy&&!error&&result?.id&&typeof result.reply==='string'&&!result.reply.trim())return reject(emptyResponseError(provider,1));
      const incomplete=error||!result?.id||typeof result.reply!=='string'||!result.reply.trim();
      const detected=diagnoseCliFailure(provider,error,diagnostic);
      if(incomplete)return reject(detected);
      const toolFailure=provider==='codex'&&(
        diagnoseCliFailure(provider,null,(stderr||'')+'\n'+(result.toolDiagnostics||'')).cliCode==='windows_runtime'||
        /^Failed to create unified exec process: app runtime provisioning service/i.test(result.reply.trim())
      );
      if(toolFailure){
        const issue=diagnoseCliFailure(provider,null,'app runtime provisioning service');
        result.issue={code:issue.cliCode,message:issue.message};
      }
      delete result.toolDiagnostics;
      if(agy&&options.rank&&result?.id)cleanAgyJudgeSession(result.id);
      resolve(result);
    });
    if(provider==='codex'&&(options.progressFile||options.interimFile)){
      let codexBuf='';
      child.stdout?.on('data',chunk=>{
        codexBuf+=chunk;
        for(let at=codexBuf.indexOf('\n');at>=0;at=codexBuf.indexOf('\n')){
          const line=codexBuf.slice(0,at);codexBuf=codexBuf.slice(at+1);
          try{
            const ev=JSON.parse(line);
            const info=describeStreamProgress(ev);
            if(info)writeProgress(info.step,info.text);
            if(interim){
              const phase=ev.type==='item.completed'?'completed':ev.type==='item.started'?'started':'';
              interim.onItem(phase,ev.item?.type,ev.item?.text);
            }
          }catch{}
        }
      });
    }
    child.stdin.on('error',()=>{});
    child.stdin.end(agy?undefined:prompt);
  });
}


function discoverModels(project,provider){
  const [file,...prefix]=cliCommand(provider);
  if(provider==='agy')return new Promise((resolve,reject)=>{
    execFile(file,[...prefix,'models'],{cwd:project,timeout:20000,windowsHide:HIDE_CONSOLE,maxBuffer:1024*1024},(error,stdout,stderr)=>{
      if(error)return reject(Error(/sign in|not logged in/i.test(stderr)?'Antigravity CLI에 로그인한 뒤 다시 확인하세요.':'Antigravity 모델 목록을 가져오지 못했어요.'));
      const models=stdout.split(/\r?\n/).flatMap(line=>{
        const [id,label]=line.trim().split('\t');
        return id&&label?[{id,label}]:[];
      });
      resolve(models);
    });
  });
  const claude=provider==='claude';
  const args=claude?['--print','--input-format','stream-json','--output-format','stream-json','--verbose','--no-session-persistence']:['app-server'];
  return new Promise((resolve,reject)=>{
    const child=require('node:child_process').spawn(file,[...prefix,...args],{cwd:project,windowsHide:HIDE_CONSOLE,stdio:['pipe','pipe','ignore']});
    const reader=require('node:readline').createInterface({input:child.stdout});
    let done=false, requestId=2;
    const models=[];
    const finish=(error)=>{
      if(done)return;
      done=true;clearTimeout(timer);reader.close();child.kill();
      if(error)reject(error);else resolve(models);
    };
    const timer=setTimeout(()=>finish(Error('CLI 모델 목록 응답 시간이 초과됐어요.')),15000);
    const send=data=>child.stdin.write(JSON.stringify(data)+'\n');
    child.stdin.on('error',()=>{});
    child.once('error',()=>finish(Error('CLI 실행 파일을 찾거나 실행할 수 없어요.')));
    child.once('exit',()=>finish(Error('모델 목록을 받기 전에 CLI가 종료됐어요.')));
    reader.on('line',line=>{
      let event;try{event=JSON.parse(line);}catch{return;}
      if(claude){
        if(event.type!=='control_response'||event.response?.request_id!=='models')return;
        const list=event.response.response?.models;
        if(!Array.isArray(list))return finish(Error('Claude Code 모델 목록을 가져오지 못했어요.'));
        for(const item of list)if(item.value)models.push({id:item.value,label:item.displayName||item.value});
        return finish();
      }
      if(event.id===1){
        if(event.error)return finish(Error('Codex app-server를 초기화하지 못했어요.'));
        send({method:'initialized'});
        send({id:requestId,method:'model/list',params:{limit:50}});
      }else if(event.id===requestId){
        if(!Array.isArray(event.result?.data))return finish(Error('Codex 모델 목록을 가져오지 못했어요.'));
        for(const item of event.result.data){const id=item.model||item.id;if(id)models.push({id,label:item.displayName||id});}
        if(event.result.nextCursor&&models.length<500)send({id:++requestId,method:'model/list',params:{limit:50,cursor:event.result.nextCursor}});
        else finish();
      }
    });
    if(claude)send({type:'control_request',request_id:'models',request:{subtype:'initialize'}});
    else send({id:1,method:'initialize',params:{clientInfo:{name:'agent-room',version:appVersion}}});
  });
}

module.exports={_skipSleepGap:skipSleepGap,_codexJudgeConfig:codexJudgeConfig,_buildStreamArgs:(...a)=>buildStreamArgs(...a),_createStreamHost:(...a)=>createStreamHost(...a),_createAcpHost:(...a)=>createAcpHost(...a),_setJudgeHostFactory:fn=>{judgeHostFactory=fn;},_setAgyJudgeCleaner:fn=>{agyJudgeCleaner=fn;},_setAgyJudgeCleanupReporter:fn=>{agyJudgeCleanupReporter=fn;},_judgeTuning:o=>{if(o.gapMs!==undefined)JUDGE_MAX_GAP_MS=o.gapMs;if(o.claudeReuse!==undefined)JUDGE_CLAUDE_REUSE=o.claudeReuse;},runCodex,runWarmTurn,prewarmJudge,runWarmJudge,invalidateWarm,invalidateWarmJudge,closeAllWarm,refreshCodexLimits,refreshAgyLimits,discoverModels,diagnoseCliFailure,cliCommand,sumUsage,parseCodex,recordToolStat,applyAgyCumulativeDelta,stripFlushedAgyInterims};

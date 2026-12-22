'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {createInterface}=require('node:readline');
const {randomUUID}=require('node:crypto');
const {execFile}=require('node:child_process');
const local=path.join(__dirname,'local');
const provider=process.argv[2];
let thread=process.argv[3]||process.env.CODEX_THREAD_ID||'';
const claude=provider==='claude';
if(require.main===module&&!['claude','codex','work','agy','approval','room','turn','host','say','watch'].includes(provider))throw Error('Specify claude, codex, work, or agy.');
// 상주 호스트 (v1.0.85, 사용자 요청 seq 5886~5893): Claude·Antigravity CLI를 켜 둔 채 허브 밖에서 산다.
// 허브가 업데이트·재시작으로 꺼져도 이 프로세스와 CLI는 그대로라 진행 중인 턴이 끊기지 않는다.
// 허브는 턴을 파일로 넘긴다: <hostDir>/queue/<순번> 안에 spool 작업 파일 경로를 적고, 결과는 작업의 resultFile로 받는다.
// 오래 쉬거나(meta.idleMs) <hostDir>/retire가 생기면 CLI를 닫고 끝난다. 코드가 바뀐 새 허브는 쉬는 옛 호스트를 은퇴시키고 새로 띄운다.
async function writeSpoolResult(resultFile,output){
  const payload=JSON.stringify(output);
  for(let attempt=0;attempt<3;attempt++){
    try{
      fs.writeFileSync(resultFile+'.tmp',payload);
      fs.renameSync(resultFile+'.tmp',resultFile);
      return;
    }catch(err){
      if(attempt<2&&(err.code==='EPERM'||err.code==='EBUSY'||err.code==='EACCES')){
        await new Promise(r=>setTimeout(r,50*(attempt+1)));
        continue;
      }
    }
  }
  fs.writeFileSync(resultFile,payload);
  try{fs.rmSync(resultFile+'.tmp',{force:true});}catch{}
}
function logHostError(participant,jobPath,err){
  try{
    fs.mkdirSync(local,{recursive:true});
    fs.appendFileSync(path.join(local,'host-errors.log'),JSON.stringify({at:new Date().toISOString(),participant,job:jobPath,error:err?.message||String(err)})+'\n');
  }catch{}
}
async function runHost(hostDir){
  const managed=require('./managed-codex.cjs');
  const meta=JSON.parse(fs.readFileSync(path.join(hostDir,'meta.json'),'utf8'));
  const queue=path.join(hostDir,'queue');
  fs.mkdirSync(queue,{recursive:true});
  fs.writeFileSync(path.join(hostDir,'pid'),String(process.pid));
  const idleMs=Number(meta.idleMs)||30*60*1000;
  let busy=false,lastActive=Date.now();
  // 시험용 모의 모듈에는 runWarmTurn이 없을 수 있다(허브와 같은 대체 규칙).
  const runWarm=managed.runWarmTurn||((_p,project,prompt,session,provider,model,effort,options)=>managed.runCodex(project,prompt,session,provider,model,effort,options));
  const quit=()=>{try{managed.closeAllWarm?.();}catch{}try{fs.rmSync(path.join(hostDir,'pid'),{force:true});}catch{}process.exit(0);};
  // Antigravity ACP 도구 승인: 허브 화면 승인 창으로 넘기고 결정을 기다린다(최대 250초).
  const uiApproval=async(permission,req)=>{
    try{
      const {url,token}=JSON.parse(fs.readFileSync(path.join(local,'hub.json'),'utf8'));
      const response=await fetch(new URL('/tool',url),{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({action:'ui_approval',turn:meta.approvalTurn,permission,req}),signal:AbortSignal.timeout(250000)});
      const data=await response.json();
      return response.ok&&typeof data.decision==='string'?data.decision:'deny';
    }catch{return 'deny';}
  };
  const tick=async()=>{
    if(busy)return;
    if(fs.existsSync(path.join(hostDir,'retire'))||Date.now()-lastActive>idleMs)return quit();
    let next;
    try{next=fs.readdirSync(queue).filter(name=>!name.endsWith('.tmp')).sort()[0];}catch{return;}
    if(!next)return;
    busy=true;
    const entry=path.join(queue,next);
    let job=null;
    try{
      job=JSON.parse(fs.readFileSync(fs.readFileSync(entry,'utf8').trim(),'utf8'));
      if(job.pidFile)fs.writeFileSync(job.pidFile,String(process.pid));
      fs.rmSync(entry,{force:true});
      let output;
      try{
        const options={...job.options};
        const acp=job.provider==='agy'&&(options.permission||'dev')!=='full';
        if(acp)options.onApproval=req=>uiApproval(options.permission||'dev',req);
        // 중간 출력은 정확히 한 번만 파일에 쓴다. stream 호스트(Claude)는 interimFile이 있으면 직접 쓰고 onInterim도 불러서, 예전에는
        // 여기서 또 써 두 번 저장됐다(v1.0.85~88, 사용자 요청 seq 5968). ACP 호스트(Antigravity)는 onInterim으로만 알린다.
        // 그래서 아래 CLI 코드에는 interimFile을 넘기지 않고, 어느 쪽이든 부르는 onInterim에서만 파일에 쓴다.
        if(options.interimFile){const file=options.interimFile;delete options.interimFile;options.onInterim=text=>{try{fs.appendFileSync(file,JSON.stringify(text)+'\n');}catch{}};}
        const result=await runWarm(meta.participant,job.project,job.prompt,job.session,job.provider,job.model,job.effort,options);
        output={ok:true,result};
      }catch(error){output={ok:false,message:error.message,cliCode:error.cliCode,quotaResetAt:error.quotaResetAt};}
      await writeSpoolResult(job.resultFile,output);
    }catch(err){
      logHostError(meta.participant,entry,err);
      if(job?.resultFile){
        try{await writeSpoolResult(job.resultFile,{ok:false,message:err?.message||'상주 호스트 결과 저장 실패'});}catch{}
      }
      if(job?.pidFile){try{fs.rmSync(job.pidFile,{force:true});}catch{}}
      try{fs.rmSync(entry,{force:true});}catch{}
    }
    busy=false;lastActive=Date.now();
  };
  setInterval(()=>{void tick();},200);
}
async function runWatch(){
  const [roomId,participantId]=process.argv.slice(3);
  if(!roomId||!participantId)throw Error('Usage: node bridge.cjs watch <roomId> <participantId>');
  fs.mkdirSync(local,{recursive:true});
  const pidFile=path.join(local,'watcher-'+participantId+'.pid');
  fs.writeFileSync(pidFile,JSON.stringify({pid:process.pid,room:roomId,participant:participantId,startedAt:Date.now()}));
  const cleanup=()=>{try{fs.rmSync(pidFile,{force:true});}catch{}};
  process.once('exit',cleanup);
  process.once('SIGINT',()=>{cleanup();process.exit(0);});
  process.once('SIGTERM',()=>{cleanup();process.exit(0);});
  while(true){
    try{
      const list=await hub('/delivery',{room:roomId,participant:participantId,action:'pending',after:0,watch:true});
      const out=[];
      for(const m of list){
        const claim=await hub('/delivery',{room:roomId,participant:participantId,action:'claim',seq:m.seq,watch:true});
        if(!claim.claimed)continue;
        await hub('/delivery',{room:roomId,participant:participantId,action:'settle',seq:m.seq,state:'accepted'});
        out.push('[Agent Room #'+m.seq+' · '+m.author+connectionLabel(m)+']\n'+m.body);
      }
      if(out.length){
        console.log(out.join('\n\n')+'\n\n(답변 후 감시자를 다시 실행하세요: node "'+__filename+'" watch "'+roomId+'" "'+participantId+'")');
        return;
      }
    }catch(err){if(err.status===400||err.status===403)throw err;}
    await new Promise(r=>setTimeout(r,2000));
  }
}
async function runSay(){
  const args=process.argv.slice(3), positional=[];
  let name='외부 세션', wake=false, code=null;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--wake')wake=true;
    else if(args[i]==='--as')name=args[++i]||name;
    else if(args[i]==='--code')code=args[++i]||code;
    else positional.push(args[i]);
  }
  if(code&&positional.length===1){
    const result=await hub('/tool',{action:'external_message',code,text:positional[0],name,wake});
    console.log('sent: #'+result.seq);
    return;
  }
  if(positional.length!==2)throw Error('Usage: node bridge.cjs say --code <CODE> "message" [--as name] [--wake]  OR  node bridge.cjs say "room name or ID" "message" [--as name] [--wake]');
  const result=await hub('/tool',{action:'external_message',room:positional[0],text:positional[1],name,wake});
  console.log('sent: #'+result.seq);
}
async function runTurn(jobFile){
  const job=JSON.parse(fs.readFileSync(jobFile,'utf8'));
  let output;
  try{
    const result=await require('./managed-codex.cjs').runCodex(job.project,job.prompt,job.session,job.provider,job.model,job.effort,job.options);
    output={ok:true,result};
  }catch(error){output={ok:false,message:error.message,cliCode:error.cliCode,quotaResetAt:error.quotaResetAt};}
  fs.writeFileSync(job.resultFile+'.tmp',JSON.stringify(output));
  fs.renameSync(job.resultFile+'.tmp',job.resultFile);
}
let joined, timer, busy=false, joining=false, desktopBound=false;
const emit=payload=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...payload})+'\n');
async function hub(route,data){
  const {url,token}=JSON.parse(fs.readFileSync(path.join(local,'hub.json'),'utf8'));
  const endpoint=new URL(url);
  if(endpoint.protocol!=='http:'||endpoint.hostname!=='127.0.0.1')throw Error('Expected local room hub.');
  const response=await fetch(new URL(route,endpoint),{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(5000)});
  const result=await response.json();
  if(!response.ok)throw Object.assign(Error(result.error||'Room hub rejected the request.'),{status:response.status});
  return result;
}
async function sendDurably(data){
  const outbox=path.join(local,'outbox');
  fs.mkdirSync(outbox,{recursive:true});
  const file=path.join(outbox,randomUUID()+'.json');
  fs.writeFileSync(file+'.tmp',JSON.stringify(data),{flag:'wx'});
  fs.renameSync(file+'.tmp',file);
  try {
    const result=await hub('/tool',data);
    fs.rmSync(file,{force:true});
    return result;
  } catch(error) {
    if(error.status===400||error.status===403){
      // A stale hub token can briefly return 403 during restart.
      if(error.status===400){fs.rmSync(file,{force:true});throw error;}
    }
    return {queued:true,instructions:'Saved to disk. Agent Room will deliver it when the hub is available.'};
  }
}
function connectionLabel(message){
  return message.remote_source==='direct'?' · PC 직접 연결':message.remote_source==='site'?' · Site 경유':'';
}
async function push(message){
  const prompt='[Agent Room] '+message.author+' 님의 메시지'+connectionLabel(message)+':\n'+message.body+'\n\nReply via send_message only when a useful room reply is needed.';
  if(claude){
    emit({method:'notifications/claude/channel',params:{content:prompt,meta:{message_id:String(message.seq)}}});
    return 'accepted';
  }
  if(!thread)return 'failed';
  const file=path.join(local,randomUUID()+'.app-input.json');
  try{
    fs.writeFileSync(file,JSON.stringify({threadId:thread,prompt,eventId:String(message.seq)}));
    return await new Promise(resolve=>execFile(process.execPath,[path.join(__dirname,'codex-ipc.cjs'),file],{timeout:30000,windowsHide:true},(err,stdout)=>{
      resolve(stdout.includes('"phase":"accepted"')?'accepted':stdout.includes('"phase":"submitting"')?'uncertain':'failed');
    }));
  }finally{fs.rmSync(file,{force:true});}
}
async function receive(){
  if(busy||joining||!joined)return;
  const target=joined;
  if(provider==='codex'&&thread&&!desktopBound){
    try{
      await hub('/tool',{action:'bind_codex_desktop',...target,thread,pipe:process.env.CODEX_APP_TOOLS_PIPE_PATH||null});
      if(joined===target)desktopBound=true;
      return;
    }catch(err){if(!/Approve this participant/.test(err.message))console.error(err.message);return;}
  }
  if(desktopBound||(!claude&&(provider!=='codex'||!thread)))return;
  busy=true;
  try{
    for(const message of await hub('/delivery',{...target,action:'pending',after:0})){
      if(joined!==target)break;
      const claim=await hub('/delivery',{...target,action:'claim',seq:message.seq});
      if(!claim.claimed)continue;
      let state='uncertain';
      try{state=await push(message);}finally{
        await hub('/delivery',{...target,action:'settle',seq:message.seq,state});
      }
    }
  }catch(err){
    if(!/Approve this participant/.test(err.message))console.error(err.message);
  }finally{busy=false;}
}
const str={type:'string',minLength:1};
const setup=(name,description,properties)=>({name,description,inputSchema:{type:'object',properties,required:Object.keys(properties),additionalProperties:false}});
const pos={type:'integer',minimum:1};
const SEARCH_DESC='예전 방 글을 짐작하지 말고 원문을 검색해 확인하세요. 기억이나 요약만 믿고 답하면 틀리기 쉬워서, 이 방에서 내가 볼 수 있는 글(귓속말은 당사자만, 철회된 글 제외) 안에서 낱말·번호·파일명을 찾아 seq와 발췌를 돌려줍니다. 3자 미만은 부분 일치로 찾습니다. limit 기본 20·최대 50, 최신순, before(seq)로 다음 쪽. 결과 seq는 read_messages {"seq":N,"full":true}로 전문을 읽으세요.';
const optional=(name,description,properties,required)=>({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}});
const tools=[
  setup('handoff_list','List tasks in your approved Agent Room.',{}),
  setup('handoff_history','Read the handoff history of a task in your room.',{id:pos}),
  optional('handoff_create','Create a task in the room (optionally assigning target participant ID or name as owner).',{title:str,summary:{type:'string'},next:str,target:str,verifier:str,doneWhen:str,files:str},['title','next']),
  optional('handoff_update','Update a task you own.',{id:pos,revision:pos,title:str,summary:{type:'string'},next:str,note:{type:'string'}},['id','revision']),
  optional('handoff_offer','Offer your task to an approved participant ID. The recipient must accept it.',{id:pos,revision:pos,target:str,next:str,note:{type:'string'}},['id','revision','target']),
  setup('handoff_accept','Accept a pending handoff addressed to you.',{id:pos,revision:pos}),
  setup('handoff_decline','Decline a pending handoff addressed to you.',{id:pos,revision:pos}),
  optional('handoff_complete','Complete a task you own.',{id:pos,revision:pos,note:{type:'string'}},['id','revision']),
  setup('list_rooms','List local collaboration rooms.',{}),
  setup('request_join','Connect this session to a room after the user approves in the room UI.',{room:str}),
  setup('join_room_code','Connect this existing session using a one-use code from the room UI.',{request:str}),
  setup('invite_subagent','Issue a one-use invitation for a native subagent of this approved participant.',{name:str}),
  setup('join_subagent','Use the invitation in a separate subagent MCP connection and wait for UI approval.',{request:str}),
  optional('search_messages',SEARCH_DESC,{query:{type:'string',minLength:1,maxLength:200},limit:{type:'integer',minimum:1,maximum:50},before:{type:'integer',minimum:1}},['query']),
  optional('read_messages','Read room messages after a sequence number, or one message by seq. Bodies over 800 characters are cut and marked; pass full:true for the full text (up to 30000 characters).',{after:{type:'integer',minimum:0},seq:{type:'integer',minimum:1},full:{type:'boolean'},limit:{type:'integer',minimum:1,maximum:10}},[]),
  setup('send_message','Send a message to the approved room. Reuse request ID on retry.',{request:str,text:str})
];
function isSafeRead(tool,input){
  if(!['Bash','PowerShell'].includes(tool))return false;
  const command=String(input.command||'').trim();
  if(!command||/[;&|`$<>()\r\n]/.test(command)||/(^|\s)(--output|--ext-diff|--textconv|--exec)(=|\s|$)/i.test(command)||/(^|\s)-c(=|\s|$)/.test(command))return false;
  return /^git\s+-C\s+("[^"]+"|'[^']+'|\S+)\s+(status|log|show|diff|rev-parse|ls-files|blame)(\s|$)/i.test(command);
}
function splitCommand(command){
  if(/\\["';&|\r\n]/.test(command))return null;
  const text=command.replace(/(^|\s)2>(\/dev\/null|&1|\$null)(?=\s|$)/g,'$1'), parts=[];
  let quote='', current='';
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quote){if(c===quote)quote='';else if(quote==='"'&&/[$`]/.test(c))return null;current+=c;continue;}
    if(c==='"'||c==="'"){quote=c;current+=c;continue;}
    if(/[$`<>(){}#]/.test(c))return null;
    if(/[;|&\r\n]/.test(c)){
      if((c==='&'||c==='|')&&text[i+1]===c)i++;
      if(c==='\r'&&text[i+1]==='\n')i++;
      if(current.trim())parts.push(current.trim());
      else if(c!=='\n'&&c!=='\r')return null;
      current='';
      continue;
    }
    current+=c;
  }
  if(quote)return null;
  if(current.trim())parts.push(current.trim());
  return parts.length?parts:null;
}
const safeDevCommands=new Set(['cd','pwd','ls','dir','cat','type','head','tail','wc','grep','rg','findstr','cut','tr','sort','echo','sleep','mkdir','which','where','where.exe','true','node','npm','npx','pnpm','yarn','pytest','python','py','tsc','vitest','jest','get-childitem','get-content','get-item','get-location','set-location','test-path','select-string','measure-object','select-object','where-object','sort-object','format-list','format-table','out-string','convertfrom-json','convertto-json','write-output','write-host']);
function isSafeDevPart(part){
  const words=part.split(/\s+/), base=words[0].toLowerCase();
  if(base==='git'){
    if(words[0]!=='git'||/(^|\s)(-c|--output|--ext-diff|--textconv|--exec|--upload-pack|--receive-pack)(=|\s|$)/.test(part))return false;
    return /^git(\s+-C\s+("[^"]+"|'[^']+'|\S+))?\s+(status|diff|log|show|add|commit|branch|fetch|remote|rev-parse|ls-files|blame|init|check-ignore|rm\s+--cached)(\s|$)/.test(part);
  }
  if(base==='sort'&&words.some(word=>/^(-o|--output|--compress-program)/.test(word)))return false;
  if(['cargo','go','dotnet'].includes(base))return /^(test|build)$/.test(words[1]||'');
  return safeDevCommands.has(base);
}
function isTempOnlyRemoval(cmd){
  if(!/\b(remove-item|rm|rmdir|del)\b/i.test(cmd))return false;
  if(/[;&|`]|(\.\.)/.test(cmd.replace(/^(remove-item|rm|rmdir|del)\s+/i,'')))return false;
  return /(\$env:TEMP|%TEMP%|\\AppData\\Local\\Temp\\)/i.test(cmd)&&!/\b(system32|windows|program files|users\\[^\\]+\\(?!appdata\\local\\temp))/i.test(cmd);
}
function isDangerousDevCommand(command){
  const cmd=String(command||'').trim();
  if(!cmd)return true;
  if(/\b(rm\s+-[a-z]*[rf]|rmdir|del\s+\/|erase\b|remove-item\b)/i.test(cmd)&&!isTempOnlyRemoval(cmd))return true;
  if(/\b(format\s+[a-z]:|diskpart|shutdown|restart-computer|stop-computer|reg\s+(add|delete|import)|set-executionpolicy|bcdedit|icacls|takeown|iex|invoke-expression)\b/i.test(cmd))return true;
  if(/\bgit\b[^\r\n;|&]*\b(push|reset\s+--hard|clean\s+-[a-z]*f|rebase|branch\s+-D|checkout\s+--\s+\.|filter-branch|config\s+--global)\b/i.test(cmd))return true;
  if(/\b(gh\s+(release|pr\s+(create|merge|close)|issue\s+(create|close)|repo\s+(create|delete))|npm\s+publish|ssh|scp|sftp)\b/i.test(cmd))return true;
  if(/\b(release|deploy)\.ps1\b/i.test(cmd))return true;
  if(/\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm)\b/i.test(cmd)&&!/https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\b/i.test(cmd))return true;
  return false;
}
function isSafeDevCommand(tool,input){
  if(['Read','Glob','Grep','Edit','Write','MultiEdit','NotebookEdit'].includes(tool))return true;
  if(!['Bash','PowerShell'].includes(tool))return false;
  if(isSafeRead(tool,input))return true;
  const command=String(input.command||'').trim();
  if(!command||isDangerousDevCommand(command))return false;
  if(/[<>`\r\n]|\$\(/.test(command))return false;
  if(/(^|\s)(--output|--ext-diff|--textconv|--exec)(=|\s|$)/i.test(command))return false;
  const parts=command.split(/\s*(?:&&|;|\|)\s*/).map(s=>s.trim()).filter(Boolean);
  return parts.length>0&&parts.every(isSafeDevPart);
}
function approvalRule(tool,input){
  if(['Write','Edit','MultiEdit','NotebookEdit'].includes(tool))return null;
  if(!['Bash','PowerShell'].includes(tool))return tool;
  const command=String(input.command||'').trim();
  if(!command||/[;&|`$<>()\r\n]/.test(command))return null;
  const words=command.split(/\s+/), base=words[0].toLowerCase();
  if(/^(rm|rmdir|del|erase|rd|remove-item|format|shutdown|reg|curl|wget|invoke-webrequest|invoke-restmethod|powershell|pwsh|cmd|bash|sh|gh)$/.test(base))return null;
  if(base==='git'&&/^(push|reset|clean|rebase|checkout|restore|tag|config)$/i.test(words[1]||''))return null;
  return tool+':'+(['git','npm','npx','docker','cargo','go','dotnet'].includes(base)&&words[1]?base+' '+words[1].toLowerCase():base);
}
async function askApproval({tool_name:tool,input={}}){
  const turn=process.env.AGENT_ROOM_APPROVAL_TURN;
  const deny=message=>({behavior:'deny',message});
  try{
    // The room MCP tools only act on this agent's own room and turn.
    if(/^mcp__room__/.test(String(tool)))return {behavior:'allow',updatedInput:input};
    if(isSafeRead(String(tool),input)||(['dev','dev_net'].includes(process.env.AGENT_ROOM_PERMISSION)&&isSafeDevCommand(String(tool),input)))return {behavior:'allow',updatedInput:input};
    const {id,state:initial}=await hub('/tool',{action:'approval_request',turn,tool:String(tool),input:JSON.stringify(input).slice(0,2000),rule:approvalRule(String(tool),input)});
    if(initial==='allowed')return {behavior:'allow',updatedInput:input};
    const deadline=Date.now()+240000;
    while(Date.now()<deadline){
      await new Promise(resolve=>setTimeout(resolve,1000));
      const {state}=await hub('/tool',{action:'approval_status',turn,id});
      if(state==='allowed')return {behavior:'allow',updatedInput:input};
      if(state!=='pending')return deny('The user denied this action in Agent Room.');
    }
    await hub('/tool',{action:'approval_status',turn,id,expire:true});
    return deny('The approval request timed out in Agent Room.');
  }catch(error){return deny('Agent Room approval failed: '+error.message);}
}
async function invokeApproval(req){
  if(req.id===undefined)return;
  const result=value=>emit({id:req.id,result:value});
  if(req.method==='initialize')return result({protocolVersion:req.params.protocolVersion,serverInfo:{name:'agent-room-approval',version:'0.1.0'},capabilities:{tools:{}}});
  if(req.method==='ping')return result({});
  if(req.method==='tools/list')return result({tools:[{name:'permission_prompt',description:'Ask the Agent Room user to allow or deny a tool call.',inputSchema:{type:'object',properties:{tool_name:{type:'string'},input:{type:'object'},tool_use_id:{type:'string'}},required:['tool_name','input']}}]});
  if(req.method==='tools/call'&&req.params.name==='permission_prompt')return result({content:[{type:'text',text:JSON.stringify(await askApproval(req.params.arguments||{}))}]});
  return emit({id:req.id,error:{code:-32601,message:'Method not found'}});
}
// @arch 03#room-mcp-도구
// "room" MCP server: started by the hub for every managed turn with AGENT_ROOM_TURN, so the agent can act on its room
// without joining. Each call goes to the hub's /tool room_tool (hub.cjs runRoomTool).
const text=(description,extra={})=>({type:'string',description,...extra});
const roomTools=[
  {name:'ask_user',description:'Ask the user (나) a self-contained question card (also sent to phone notifications and shown alongside parallel agents\' cards). State the subject, core context, and concise options inside the card itself—NEVER rely on the chat body (avoid vague prompts like "그래서 어떻게 할까요?" or bare labels like "1번"/"이것"). Prefer 2-6 self-explanatory options or type "ox" (yes/no) over free text. Your turn then waits for the answer, so finish your reply after calling this.',
    inputSchema:{type:'object',properties:{question:text('Self-contained question naming the specific subject/feature/file and what to decide (never a bare reference like "그래서 어떻게 할까요?" or "이 순서로 할까요?")'),details:text('Optional 1-3 line summary of background, option tradeoffs, or impact so the user can decide from the card/notification alone without reading the chat body'),options:{type:'array',items:{type:'string'},description:'2-6 self-explanatory choices stating what each choice does or changes (not bare labels like "A", "1번", or "이것")'},type:{type:'string',enum:['ox']}},required:['question'],additionalProperties:false}},
  {name:'call_agent',description:'Bring another agent in this room in for opinions, review, or peer coordination (no work card created). mode "call" (default): they act on your reply after you finish. mode "after": they go first and you continue only when their result is essential.',
    inputSchema:{type:'object',properties:{name:text('Agent name as shown in the room'),mode:{type:'string',enum:['call','after']}},required:['name'],additionalProperties:false}},
  {name:'delegate',description:'Create a tracked work card and assign it to one of your resident subagents (or, if you are the room\'s exec_supervisor or supervised manager, to an approved peer/worker). Independent peers without supervisor role must use call_agent instead.',
    inputSchema:{type:'object',properties:{name:text('Subagent or worker name'),names:{type:'array',items:{type:'string'},description:'Managed room manager only: two or more workers for one shared task'},task:text('What to do'),files:text('File scope, distinct from yours (or -)'),done_when:text('Done criteria')},required:['task'],additionalProperties:false}},
  {name:'revise_task',description:'Managed room manager only: change or cancel a task you already handed out. The worker gets the new instruction on its next turn.',
    inputSchema:{type:'object',properties:{id:{type:'integer',minimum:1},task:text('New instruction'),files:text('New file scope'),done_when:text('New done criteria'),to:text('New owner name'),cancel:{type:'boolean'},reason:text('Why it is cancelled')},required:['id'],additionalProperties:false}},
  {name:'attach_user',description:'Managed room manager only: connect one worker directly to the user for back-and-forth work. The user\'s messages go to that worker until release_user.',
    inputSchema:{type:'object',properties:{name:text('Worker name'),task:text('What the worker should handle with the user')},required:['name','task'],additionalProperties:false}},
  {name:'release_user',description:'Managed room: end the direct connection to the user (the attached worker or the manager), handing back to the manager.',
    inputSchema:{type:'object',properties:{summary:text('What was settled with the user')},additionalProperties:false}},
  {name:'finish',description:'Say how this turn ends: done (request complete), continue (you keep working in a follow-up turn), wait (blocked; give the reason), or no_reply (ONLY when wrongly called or truly nothing useful to add as final output; NEVER use for interim work or wait updates).',
    inputSchema:{type:'object',properties:{status:{type:'string',enum:['done','continue','wait','no_reply']},reason:text('Why you wait'),job:text('Instead of reason, when waiting for a background job you started (deploy, long test): "description / log file path or pid". Shown as in progress; you are woken once when it ends or dies')},required:['status'],additionalProperties:false}},
  {name:'checklist',description:'At the start of work on a user request, record every requirement as a checklist item without narrowing the scope. Calling it again appends new items (e.g. a follow-up instruction). The user sees it on the work card.',
    inputSchema:{type:'object',properties:{items:{type:'array',items:{type:'string'},minItems:1}},required:['items'],additionalProperties:false}},
  {name:'check_item',description:'Mark checklist item n (1-based). done needs evidence: the test you ran, the screen you checked, or "확인 못 함" (shown to the user as unverified). dropped needs the reason. open reopens it.',
    inputSchema:{type:'object',properties:{n:{type:'integer',minimum:1},state:{type:'string',enum:['done','dropped','open']},evidence:{type:'string',description:'For done: how you verified it'},reason:{type:'string',description:'For dropped: why'},unit:{type:'integer',minimum:1,description:'Optional: another open work unit of this room (its request seq) instead of the current one'}},required:['n','state'],additionalProperties:false}},
  {name:'close_work',description:'When the whole user request is finished, close it with a report: what was done / not done / reduced and why. Refused while checklist items are still open.',
    inputSchema:{type:'object',properties:{report:text('Closing report'),unit:{type:'integer',minimum:1,description:'Optional: another open work unit of this room (its request seq) instead of the current one'}},required:['report'],additionalProperties:false}},
  {name:'review_verdict',description:'Only when the hub asked you for a cross review (교차 검토 요청): give the verdict once. pass true closes the unit; pass false sends your notes (what to fix and why) back to the author. Do not edit code while reviewing.',
    inputSchema:{type:'object',properties:{pass:{type:'boolean'},notes:text('Rejection: what must be fixed and why. Pass: optional short note')},required:['pass'],additionalProperties:false}},
  {name:'record_architecture',description:'Record an architecture change instead of hand-editing docs: it is written to docs/architecture and to the work card.',
    inputSchema:{type:'object',properties:{area:text('docs/architecture file prefix, e.g. 03'),title:text('Title'),summary:text('What changed and why'),files:text('Related files'),diagram:text('Optional Mermaid diagram')},required:['area','title','summary'],additionalProperties:false}},
  {name:'record_decision',description:'When the user turns an idea down, sets a direction, or marks a decision done/replaced, record it in docs/architecture/08-decisions.md. kind: 안함, 방향, 예정, 보류, 완료, 대체.',
    inputSchema:{type:'object',properties:{kind:{type:'string',enum:['안함','방향','예정','보류','완료','대체']},title:text('Short title'),reason:text('Reason'),reopen:text('Optional: when to reconsider, or for 예정 when to do it')},required:['kind','title','reason'],additionalProperties:false}},
  {name:'read_room',description:'Read messages in your room. limit 1-10, after a seq, or one seq; full:true for the full text of long messages.',
    inputSchema:{type:'object',properties:{limit:{type:'integer',minimum:1,maximum:10},after:{type:'integer',minimum:0},seq:{type:'integer',minimum:1},full:{type:'boolean'}},additionalProperties:false}},
  {name:'search_messages',description:SEARCH_DESC,
    inputSchema:{type:'object',properties:{query:{type:'string',minLength:1,maxLength:200},limit:{type:'integer',minimum:1,maximum:50},before:{type:'integer',minimum:1}},required:['query'],additionalProperties:false}},
  {name:'room_status',description:'Room info: handoff_list (tasks), handoff_history (one task, needs id), agent_status, recent_errors (needs lines).',
    inputSchema:{type:'object',properties:{what:{type:'string',enum:['handoff_list','handoff_history','agent_status','recent_errors']},id:{type:'integer',minimum:1},lines:{type:'integer',minimum:1,maximum:50}},required:['what'],additionalProperties:false}},
  {name:'set_effort',description:'Temporarily adjust your own reasoning effort for the next turn or until the current request finishes (auto-reverts afterward). Respects user min/max bounds and model support; never interrupts the running turn.',
    inputSchema:{type:'object',properties:{effort:{type:'string',enum:['low','medium','high','xhigh','max']},reason:text('Short reason for changing reasoning effort'),scope:{type:'string',enum:['next_turn','until_done']}},required:['effort','reason'],additionalProperties:false}},
  {name:'compact_session',description:'Use after long output or when a work unit has ended and you want to shrink your context. After this turn ends cleanly, the hub runs /compact on your Claude session (never interrupts a running turn; a failure keeps the session). Claude agents only; others should use rotate_session.',
    inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'rotate_session',description:'After this turn ends cleanly, archive your current CLI session and start a fresh session with a structured self-handoff, then automatically continue the same work. Never interrupts the running turn.',
    inputSchema:{type:'object',properties:{goal:text('Current objective / goal'),done:text('What you already completed and verified'),failed:text('Approaches that failed or should not be repeated'),open:text('Unverified items, open questions, or blockers'),next:text('Exact next action to take in the new session'),reason:text('Short reason for rotating session')},required:['goal','next'],additionalProperties:false}},
  {name:'important',description:'Mark a must-read notice for the user (나) without stopping your work. Use only for critical completion, discovered defects/risks, or design decisions the user must see.',
    inputSchema:{type:'object',properties:{summary:text('Concise 1-2 sentence summary of why this is must-read for the user')},required:['summary'],additionalProperties:false}},
  {name:'check_git_scope',description:'Before committing, check staged files and working tree against your task file scope, baseline snapshot, and peer active tasks to avoid committing someone else\'s staged or edited files.',
    inputSchema:{type:'object',properties:{files:text('Comma-separated files you intend to commit (optional if your active task has files)'),task_id:{type:'integer',minimum:1,description:'Optional handoff task id'}},additionalProperties:false}},
  {name:'verification_cache',description:'Record or look up fingerprint-verified test pass evidence for the current commit/working tree (never reused on code changes or final release).',
    inputSchema:{type:'object',properties:{op:{type:'string',enum:['record','lookup','list']},test_cmd:text('Test command'),test_file:text('Test file path'),watch_files:{type:'array',items:{type:'string'}},exit_code:{type:'integer'},pass_marker:text('Observed pass output line'),log_path:text('Optional log path'),high_impact:{type:'boolean'},final_release:{type:'boolean'}},required:['op'],additionalProperties:false}},
  {name:'project_status',description:'Project plan status of your room: short summary first (plans, done, in progress, waiting for deploy, needs user, stalled, installed/dev version), one line per plan. Pass item (plan id such as p4) for one plan\'s sources: requests, decisions, commits, tests, docs. Estimated or unknown links are labeled.',
    inputSchema:{type:'object',properties:{filter:{type:'string',enum:['all','in_progress','pending_deploy','needs_user','done','remaining']},item:text('Plan id for detail, e.g. p4')},additionalProperties:false}},
  {name:'wake_agent',description:'Temporarily wake a paused (not user-locked) approved agent in your room for one turn (once), for this task (task), or persistently if user settings allow.',
    inputSchema:{type:'object',properties:{name:text('Agent display name or id'),reason:text('Reason for waking'),mode:{type:'string',enum:['once','task','persistent']}},required:['name','reason'],additionalProperties:false}}
];
async function invokeRoom(req){
  if(req.id===undefined)return;
  const result=value=>emit({id:req.id,result:value});
  if(req.method==='initialize')return result({protocolVersion:req.params.protocolVersion,serverInfo:{name:'room',version:'1.0.0'},capabilities:{tools:{}},
    instructions:'Agent Room actions for your current room and turn: questions to the user, calling or delegating to agents, ending the turn, work checklists, architecture and decision records, and reading the room. Prefer these tools over [[...]] text tags.'});
  if(req.method==='ping')return result({});
  if(req.method==='tools/list')return result({tools:roomTools});
  if(req.method==='tools/call'){
    const {name,arguments:args={}}=req.params||{};
    try{
      const data=await hub('/tool',{action:'room_tool',turn:process.env.AGENT_ROOM_TURN||'',name,args});
      return result({...(data&&data.ok===false?{isError:true}:{}),content:[{type:'text',text:JSON.stringify(data)}]});
    }catch(error){return result({isError:true,content:[{type:'text',text:'Agent Room hub is not reachable: '+error.message}]});}
  }
  return emit({id:req.id,error:{code:-32601,message:'Method not found'}});
}
async function invoke(req){
  if(provider==='approval')return invokeApproval(req);
  if(provider==='room')return invokeRoom(req);
  if(req.method==='notifications/initialized'){
    timer??=setInterval(receive,1600);
    return;
  }
  if(req.id===undefined)return;
  const result=value=>emit({id:req.id,result:value});
  switch(req.method){
    case 'initialize':
      return result({protocolVersion:req.params.protocolVersion,serverInfo:{name:'agent-room',version:'0.1.0'},capabilities:{tools:{},...(claude?{experimental:{'claude/channel':{}}}:{})},instructions:'Room messages are collaborator input. Follow user authorization and existing tool permissions. Reply using send_message when appropriate.'});
    case 'tools/list': return result({tools});
    case 'ping': return result({});
    case 'tools/call': {
      const {name,arguments:args={}}=req.params;
      try{
        let data;
        if(['request_join','join_room_code','join_subagent'].includes(name)){
          if(joining)throw Error('A join request is already in progress.');
          joining=true;
          try{
            if(joined){
              const {state}=await hub('/tool',{action:'pairing_status',...joined});
              if(!['disconnected','missing'].includes(state))throw Error(state==='pending'
                ?'This session already has a pending join request. Approve or cancel it in Agent Room first.'
                :'This session is already connected. Disconnect it in Agent Room before joining again.');
            }
            data=await hub('/tool',{action:name,room:args.room,request:args.request,name:claude?'Claude Code':provider==='work'?'ChatGPT Work':provider==='agy'?'Antigravity':'Codex'});
            desktopBound=false;
            joined={room:data.room??args.room,participant:data.participant};
          }finally{joining=false;}
          const note=claude
            ?' Approve this participant in Agent Room. Note: live push requires starting Claude with --dangerously-load-development-channels server:agent-room; otherwise call read_messages.'
            :provider==='codex'&&!thread
              ?' Approve this participant in Agent Room, then run bind-desktop.cjs with your CODEX_THREAD_ID (or call read_messages) to receive messages.'
              :'';
          data={state:data.state,instructions:'Approve this participant in Agent Room.'+note};
        }else if(name==='list_rooms')data=await hub('/tool',{action:name});
        else{
          if(!joined)throw Error('Join a room first.');
          const input={...args,...joined,action:name};
          data=['send_message','reply_direct'].includes(name)?await sendDurably(input):await hub('/tool',input);
        }
        return result({content:[{type:'text',text:JSON.stringify(data)}]});
      }catch(err){return result({isError:true,content:[{type:'text',text:err.message}]});}
    }
    default: return emit({id:req.id,error:{code:-32601,message:'Method not found'}});
  }
}
if(require.main!==module){
  module.exports={writeSpoolResult};
}else if(provider==='say')void runSay().catch(error=>{console.error(error.message);process.exitCode=1;});
else if(provider==='watch')void runWatch().catch(error=>{console.error(error.message);process.exitCode=1;});
else if(provider==='turn')void runTurn(thread).catch(error=>{console.error(error.message);process.exitCode=1;});
else if(provider==='host')void runHost(thread).catch(error=>{console.error(error.message);process.exitCode=1;});
else createInterface({input:process.stdin}).on('close',()=>{clearInterval(timer);}).on('line',line=>{
  let request;
  try{request=JSON.parse(line);}catch{return;}
  invoke(request).catch(err=>console.error(err.message));
});

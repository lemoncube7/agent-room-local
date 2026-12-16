// 상주 호스트(bridge.cjs host)는 숨긴 자기 콘솔을 갖고 뜬다(AGENT_ROOM_HIDDEN_CONSOLE=1). 그 안에서는 CLI를 windowsHide 없이 띄워
// 숨긴 콘솔을 물려받게 한다. windowsHide(CREATE_NO_WINDOW)로 띄우면 CLI가 콘솔 없이 시작해, CLI가 안에서 띄우는 cmd·셸에
// 새 콘솔이 생기고 Windows Terminal 창이 잠깐 보인다(v1.0.86). 허브 프로세스 안에서는 예전처럼 windowsHide를 쓴다.
const HIDE_CONSOLE=process.env.AGENT_ROOM_HIDDEN_CONSOLE!=='1';
const fs=require('node:fs');
const {spawn,execFile}=require('node:child_process');
const {createInterface}=require('node:readline');

const IDLE_NUDGE_PROMPT='[Agent Room 무응답 점검] 15분 동안 응답이나 진행 이벤트가 없었습니다. 작업이 아직 진행 중이라면 현재 진행 상황을 짧은 중간출력으로 방에 알리고 작업을 계속 이어가세요. 5분 안에 응답이 없으면 이 턴이 자동 종료됩니다.';

function createTurnUsage(){
  let baseline=null, latest=null, recent=null;
  const fields=['inputTokens','cachedInputTokens','outputTokens'];
  const read=(value,key)=>key==='cachedInputTokens'?(value?.[key]??value?.cached_input_tokens):value?.[key];
  const valid=value=>Number.isSafeInteger(value)&&value>=0;
  return {
    update(event){
      if(!event?.last)return;
      recent=event.last;
      if(!event.total)return;
      if(!baseline){
        baseline={};
        for(const k of fields){
          const overall=read(event.total,k), delta=read(event.last,k);
          if(valid(overall)&&valid(delta)&&overall>=delta)baseline[k]=overall-delta;
        }
      }
      latest=event.total;
    },
    read(){
      const result={turns:1,costUsd:0};
      for(const k of fields){
        const total=read(latest,k),start=baseline?.[k];
        if(valid(total)&&valid(start)&&total>=start)result[k]=total-start;
      }
      return result;
    },
    lastInput(){return read(recent,'inputTokens')||0;}
  };
}

async function runAppServer(options){
  const {file,args,project,env,session,prompt,model,effort,inbox,onItem,sandbox,approvalPolicy,idleTimeoutMs,idleGraceMs,maxTurnMs}=options;
  const child=spawn(file,[...args,'app-server','--listen','stdio://'],{
    cwd:project,env,windowsHide:HIDE_CONSOLE,stdio:['pipe','pipe','pipe']
  });
  let nextId=0,stderr='',started=false,threadId,turnId,closing=false;
  let offset=0,poll,reply='';
  const usage=createTurnUsage();
  const startedWall=Date.now();
  let lastActivity=startedWall, nudgeSentAt=null;
  const pending=new Map();
  let finish,fail;
  const finished=new Promise((resolve,reject)=>{finish=resolve;fail=reject;});
  finished.catch(()=>{});
  const stop=error=>{
    if(closing)return;
    closing=true;
    for(const request of pending.values())request.reject(error);
    pending.clear();
    fail(error);
  };
  const send=message=>child.stdin.write(JSON.stringify(message)+'\n');
  const call=(method,params)=>new Promise((resolve,reject)=>{
    const id=++nextId;
    pending.set(id,{resolve,reject});
    send({id,method,params});
  });
  child.stdout.setEncoding('utf8');
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-8192);});
  child.stdin.on('error',stop);
  child.on('error',stop);
  child.on('exit',()=>stop(Error(stderr||'Codex app-server exited.')));
  const lines=createInterface({input:child.stdout});
  lines.on('line',line=>{
    let event;
    try{event=JSON.parse(line);}catch{return;}
    if(event.method&&event.id!==undefined){
      send({id:event.id,error:{code:-32601,message:'Interactive requests are unavailable in this client.'}});
      return;
    }
    const request=pending.get(event.id);
    if(request){
      pending.delete(event.id);
      if(event.error)request.reject(Object.assign(Error(event.error.message),{rpcRejected:true}));
      else request.resolve(event.result);
      return;
    }
    const data=event.params;
    if(!data||data.threadId!==threadId)return;
    const eventTurn=data.turnId??data.turn?.id;
    if(turnId&&eventTurn&&eventTurn!==turnId)return;
    lastActivity=Date.now();
    nudgeSentAt=null;
    if(event.method==='item/agentMessage/delta'&&typeof data.delta==='string'&&data.delta){
      try{onItem(event.method,{type:'agentMessage',delta:data.delta});}catch(error){stop(error);}
    }
    if(event.method==='item/started'||event.method==='item/completed'){
      if(event.method==='item/completed'&&data.item.type==='agentMessage')reply=data.item.text;
      try{onItem(event.method,data.item);}catch(error){stop(error);}
    }
    if(event.method==='thread/tokenUsage/updated')usage.update(data.tokenUsage);
    if(event.method==='turn/completed'){
      if(data.turn.status==='completed')finish();
      else stop(Error(data.turn.error?.message||'Codex turn '+data.turn.status));
    }
  });
  const startup=setTimeout(()=>stop(Error('Codex app-server startup timed out.')),20000);
  const idleLimit=Number(idleTimeoutMs)||15*60*1000;
  const graceLimit=Number(idleGraceMs)||5*60*1000;
  const maxTurn=Number(maxTurnMs)||2*60*60*1000;
  const checkMs=Math.max(50,Math.min(15000,Math.floor(Math.min(idleLimit,graceLimit)/3)));
  // @arch 03#무응답-깨우기-및-시간-제한
  const watchdog=setInterval(()=>{
    if(closing||!turnId)return;
    const now=Date.now();
    if(now-startedWall>maxTurn)return stop(Error('Codex turn exceeded '+Math.round(maxTurn/60000)+' minute limit.'));
    if(nudgeSentAt){
      if(now-nudgeSentAt>=graceLimit)return stop(Error('Codex turn timed out after '+Math.round(idleLimit/60000)+' minutes of inactivity + '+Math.round(graceLimit/60000)+'m wake-up grace.'));
    }else if(now-lastActivity>=idleLimit){
      nudgeSentAt=now;
      call('turn/steer',{threadId,expectedTurnId:turnId,input:[{type:'text',text:IDLE_NUDGE_PROMPT}]}).catch(()=>{});
    }
  },checkMs);
  watchdog.unref?.();
  const ack=(seq,state)=>fs.appendFileSync(inbox+'.ack',JSON.stringify({seq,state})+'\n');
  const pull=()=>{
    if(closing)return;
    try{
      const data=fs.readFileSync(inbox);
      const end=data.lastIndexOf(10);
      if(end<offset)return;
      const records=data.subarray(offset,end+1).toString('utf8').trimEnd().split('\n');
      offset=end+1;
      for(const line of records){
        const {seq,text}=JSON.parse(line);
        if(seq!==undefined)ack(seq,'uncertain');
        call('turn/steer',{threadId,expectedTurnId:turnId,input:[{type:'text',text}]}).then(
          result=>{if(seq!==undefined&&result.turnId===turnId)ack(seq,'accepted');},
          error=>{if(seq!==undefined&&error.rpcRejected)ack(seq,'queued');}
        ).catch(stop);
      }
    }catch(error){stop(error);}
  };
  try{
    await call('initialize',{clientInfo:{name:'agent_room',title:'Agent Room',version:'1.0.0'}});
    send({method:'initialized'});
    const threadParams={
      ...(session?{threadId:session}:{}),cwd:project,...(model?{model}:{}),
      // Set the sandbox and approval policy on every resume: a resumed thread otherwise keeps the mode of its last turn
      // (a read-only coordination turn left Codex agents stuck read-only).
      ...(sandbox?{sandbox}:{}),
      ...(approvalPolicy?{approvalPolicy}:{})
    };
    let thread;
    try{
      thread=await call(session?'thread/resume':'thread/start',threadParams);
    }catch(error){
      if(!session||!/is archived/i.test(String(error?.message||'')))throw error;
      // Codex CLI archives old rollouts automatically; unarchive once (RPC first, CLI fallback) before failing the turn.
      let unarchived=false;
      try{await call('thread/unarchive',{threadId:session});unarchived=true;}catch{}
      if(!unarchived){
        const prefix=args.length&&/\.(?:cjs|mjs|js)$/i.test(args[0])?[args[0]]:[];
        await new Promise((resolve,reject)=>execFile(file,[...prefix,'unarchive',session],{cwd:project,env,windowsHide:HIDE_CONSOLE,timeout:15000},err=>err?reject(err):resolve())).catch(()=>{});
      }
      thread=await call('thread/resume',threadParams);
    }
    threadId=thread.thread.id;
    started=true;
    const turn=await call('turn/start',{
      threadId,input:[{type:'text',text:prompt}],...(model?{model}:{}),...(effort?{effort}:{})
    });
    turnId=turn.turn.id;
    clearTimeout(startup);
    lastActivity=Date.now();
    fs.writeFileSync(inbox+'.steer','',{mode:0o600});
    poll=setInterval(pull,180);
    await finished;
    return {id:threadId,reply,usage:usage.read()};
  }catch(error){
    error.beforeTurn=!started;
    throw error;
  }finally{
    closing=true;
    clearTimeout(startup);clearInterval(watchdog);clearInterval(poll);
    lines.close();
    child.kill();
    fs.rmSync(inbox+'.steer',{force:true});
  }
}

function createWarmJudgeHost({file,args,project,env,model,effort,onClosed}){
  const child=spawn(file,[...args,'app-server','--listen','stdio://'],{
    cwd:project,env,windowsHide:HIDE_CONSOLE,stdio:['pipe','pipe','pipe']
  });
  let nextId=0,stderr='',closing=false,active=null;
  // 판정 스레드 이어 쓰기: 같은 스레드에 새 메시지만 turn/start로 추가하면 앞부분(규칙·이전 판정)이 서비스 캐시에 적중한다.
  let threadId=null,turnsOnThread=0,lastInputTokens=0,closeRequested=false;
  const resetThread=()=>{
    const retired=threadId;
    threadId=null;turnsOnThread=0;lastInputTokens=0;
    if(retired&&!closing)void call('thread/unsubscribe',{threadId:retired}).catch(()=>{});
    return retired;
  };
  const pending=new Map();
  const send=message=>{if(!closing&&child.stdin.writable)child.stdin.write(JSON.stringify(message)+'\n');};
  const call=(method,params)=>new Promise((resolve,reject)=>{
    if(closing)return reject(Error('Codex warm judge closed.'));
    const id=++nextId;
    pending.set(id,{resolve,reject});
    send({id,method,params});
  });
  const finishClose=(reason)=>{
    if(closing)return;
    closing=true;
    for(const req of pending.values())req.reject(reason||Error('Codex warm judge closed.'));
    pending.clear();
    if(active){active.reject(reason||Error('Codex warm judge closed.'));active=null;}
    lines.close();
    try{child.kill();}catch{}
    if(onClosed)try{onClosed();}catch{}
  };
  const close=(reason)=>{
    if(closing||closeRequested)return;
    closeRequested=true;
    // A completed idle judge thread has no active writer, so remove it before
    // shutting down the app-server. Never try to delete a running turn.
    const retired=!reason&&!active?threadId:null;
    if(retired){
      threadId=null;
      void call('thread/delete',{threadId:retired}).catch(()=>{}).finally(()=>finishClose(reason));
      const fallback=setTimeout(()=>finishClose(reason),1500);
      fallback.unref?.();
      return;
    }
    finishClose(reason);
  };
  child.stdout.setEncoding('utf8');
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-8192);});
  child.stdin.on('error',err=>close(err));
  child.on('error',err=>close(err));
  child.on('exit',()=>close(Error(stderr||'Codex app-server exited.')));
  const lines=createInterface({input:child.stdout});
  lines.on('line',line=>{
    let event;
    try{event=JSON.parse(line);}catch{return;}
    if(event.method&&event.id!==undefined){
      send({id:event.id,error:{code:-32601,message:'Interactive requests are unavailable in this client.'}});
      return;
    }
    const request=pending.get(event.id);
    if(request){
      pending.delete(event.id);
      if(event.error)request.reject(Object.assign(Error(event.error.message),{rpcRejected:true}));
      else request.resolve(event.result);
      return;
    }
    const data=event.params;
    if(!active||!data||data.threadId!==active.threadId)return;
    const eventTurn=data.turnId??data.turn?.id;
    if(active.turnId&&eventTurn&&eventTurn!==active.turnId)return;
    if(event.method==='item/completed'&&data.item?.type==='agentMessage')active.reply=data.item.text;
    if(event.method==='thread/tokenUsage/updated')active.usage.update(data.tokenUsage);
    if(event.method==='turn/completed'){
      const cur=active;
      active=null;
      clearTimeout(cur.timer);
      if(data.turn?.status==='completed')cur.resolve({id:cur.threadId,reply:cur.reply,usage:cur.usage.read(),lastInputTokens:cur.usage.lastInput()});
      else cur.reject(Error(data.turn?.error?.message||'Codex turn '+(data.turn?.status||'failed')));
    }
  });
  const ready=(async()=>{
    await call('initialize',{clientInfo:{name:'agent_room',title:'Agent Room',version:'1.0.0'}});
    send({method:'initialized'});
  })();
  ready.catch(()=>{});
  return {
    get alive(){return !closing&&child.exitCode===null;},
    get busy(){return Boolean(active);},
    get threadId(){return threadId;},
    get turnsOnThread(){return turnsOnThread;},
    get lastInputTokens(){return lastInputTokens;},
    resetThread,
    // opts.reuse가 true이고 스레드가 있으면 같은 스레드에 이어서(mode:'delta'), 아니면 새 스레드를 열어 전체 입력을 보낸다(mode:'full').
    async runTurn(prompt,opts={}){
      if(closing)throw Error('Codex warm judge closed.');
      if(active)throw Error('Codex warm judge busy.');
      await ready;
      const reused=Boolean(opts.reuse&&threadId);
      if(!reused){
        const retired=resetThread();
        if(retired&&!closing)try{await call('thread/delete',{threadId:retired});}catch{}
        const thread=await call('thread/start',{cwd:project,ephemeral:true,...(model?{model}:{})});
        if(thread.thread?.ephemeral!==true)throw Error('Codex could not start a non-persistent judge thread.');
        threadId=thread.thread.id;
      }
      const turnThread=threadId;
      const result=await new Promise((resolve,reject)=>{
        const cur={threadId:turnThread,turnId:null,reply:'',usage:createTurnUsage(),resolve,reject,timer:null};
        cur.timer=setTimeout(()=>{
          if(active===cur){active=null;reject(Error('Codex judge turn timed out.'));}
        },25000);
        active=cur;
        call('turn/start',{
          threadId:turnThread,input:[{type:'text',text:prompt}],...(model?{model}:{}),...(effort?{effort}:{})
        }).then(t=>{
          if(active===cur)cur.turnId=t.turn.id;
        },err=>{
          clearTimeout(cur.timer);
          if(active===cur)active=null;
          reject(err);
        });
      }).catch(error=>{resetThread();throw error;});
      turnsOnThread+=1;
      const {lastInputTokens:recentInput,...reply}=result;
      lastInputTokens=recentInput;
      return {...reply,mode:reused?'delta':'full'};
    },
    close
  };
}

module.exports={runAppServer,createWarmJudgeHost,createTurnUsage};

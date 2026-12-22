'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');
const [siteText,roomName]=process.argv.slice(2);
const deviceKey=process.env.AGENT_ROOM_DEVICE_KEY;
const siteAccess=process.env.AGENT_ROOM_SITE_ACCESS;
const localDir=path.join(__dirname,'local');
const hubPath=path.join(localDir,'hub.json');

async function request(url,options){
  const response=await fetch(url,{...options,signal:AbortSignal.timeout(12000),redirect:'error'});
  if(!response.ok)throw Object.assign(Error('HTTP '+response.status),{status:response.status});
  return response.json();
}
function post(headers,body){return {method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)};}
const MAX_RELAY_BYTES=1400000;
function clipSharePreservingTail(text,limit=30000){
  const s=String(text||'');
  if(s.length<=limit)return s;
  const omitted=s.length-limit;
  const note=`\n\n… (중간 ${omitted}자 생략 · 전체 ${s.length}자) …\n\n`;
  const avail=Math.max(200,limit-note.length);
  const headLen=Math.floor(avail*0.6);
  const tailLen=avail-headLen;
  return s.slice(0,headLen)+note+s.slice(s.length-tailLen);
}
// 휴대폰 접기 종류. PC의 접기 규칙(index.html)과 같아야 한다: 진행 상황은 progress, 시스템·협업 기록은 collab,
// 질문·승인·차단 문구는 접지 않는다. 철회된 메시지도 접지 않는다. 해당 없으면 null.
function classifyEventKind(message){
  if(!message||message.retracted)return null;
  const request=String(message.request||''), author=String(message.author||''), body=String(message.body||'');
  if(message.kind==='progress'||/^(?:progress|interim):/.test(request)||/\[\[CONTINUE\]\]/.test(body))return 'progress';
  if(/^system:(?:followup|resume|diagnose|recheck|review|cascade|coord):/.test(author)&&!/질문|승인|차단/.test(body))return 'collab';
  return null;
}
// 사용자 질문 카드 답변(answer-question:)은 질문한 에이전트에게만 배달되도록 recipient가 붙지만, 방 공개 글이다(#10208: 원격에서 안 보였음). hub.cjs isPublicUnitMsg와 같은 기준.
const isPublicMessage=m=>Boolean(m&&(!m.recipient||String(m.request||'').startsWith('answer-question:')));
function buildRelayBatch(messages,body){
  const events=[];
  const batch=[];
  let bytes=Buffer.byteLength(JSON.stringify({...body,events}));
  if(bytes>=MAX_RELAY_BYTES)throw Error('The remote agent state is too large to sync.');
  for(const message of messages.slice(0,35)){
    if(isPublicMessage(message)){
      const event={room:message.room,seq:message.seq,name:message.name,...(message.author==='human:'+message.room?{own:true}:{}),text:message.body.slice(0,30000),created:message.created};
      if(message.request?.startsWith("remote:"))event.commandId=message.request.slice(7);
      const kind=classifyEventKind(message);
      if(kind)event.kind=kind;
      if(message.remote_source)event.remoteSource=message.remote_source;
      // 내가 쓴 글은 호스팅 사이트에도 남도록 remote_source 열을 쓴다('own'). 표시 이름이 같은 다른 사람·에이전트와 섞이지 않게 작성자 구분을 이름이 아니라 이 표시로 한다.
      else if(event.own)event.remoteSource='own';
      else if(event.name==='나')event.remoteSource='peer';
      if(typeof message.shareText==='string'){event.shareText=clipSharePreservingTail(message.shareText,30000);event.shareName=message.shareName;}
      if(message.author&&!/^(human|system):/.test(message.author)&&!/^(interim|receipt|progress|coord|coord-summary|supervise-question):/.test(message.request||''))event.notifyReply=true;
      const next=Buffer.byteLength(JSON.stringify(event))+(events.length?1:0);
      if(bytes+next>MAX_RELAY_BYTES)break;
      bytes+=next;
      events.push(event);
    }
    batch.push(message);
  }
  if(messages.length&&!batch.length)throw Error('The message and agent state do not fit in one sync request.');
  return {batch,body:{...body,events}};
}
async function main(){
  const site=new URL(siteText);
  // Private ChatGPT Site or the user's own standalone Worker (e.g. *.workers.dev / custom domain). HTTPS origin only.
  const ipHost=/^\[|^\d{1,3}(\.\d{1,3}){3}$|^localhost$/i.test(site.hostname);
  if(site.protocol!=='https:'||ipHost||!site.hostname.includes('.')||site.username||site.password||site.pathname!=='/'||site.search||site.hash)throw Error('Use the private https:// origin of your ChatGPT Site or Cloudflare Worker.');
  if(!deviceKey||deviceKey.length<32)throw Error('AGENT_ROOM_DEVICE_KEY is required.');
  const relay=new URL('/api/room/device',site);
  const headers={'X-Agent-Room-Key':deviceKey,...(siteAccess?{'OAI-Sites-Authorization':'Bearer '+siteAccess}:{})};
  const readHub=()=>{
    const config=JSON.parse(fs.readFileSync(hubPath,'utf8'));
    // The token is sent to this address, so only the loopback host is accepted. The port may vary: the hub picks another one if 4317 is taken.
    if(!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(String(config.url||'')))throw Error('Unexpected local hub address.');
    return config;
  };
  let initialRoom,initialSince=0;
  const cursorPath=path.join(localDir,'remote-cursor.json');
  // A cursor file damaged by a sudden power-off must not keep the relay from starting; falling back to the room floor is safe.
  let cursor={};
  try{const parsed=JSON.parse(fs.readFileSync(cursorPath,'utf8'));if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))cursor=parsed;}catch{}
  const key=room=>site.origin+' '+room;
  // 이 PC의 고정 ID. 여러 PC가 같은 Site를 쓸 때 Worker가 방·상태·명령을 PC별로 나누는 기준이다.
  const nodePath=path.join(localDir,'remote-node.json');
  let node='';
  try{node=JSON.parse(fs.readFileSync(nodePath,'utf8')).node||'';}catch{}
  if(!/^[0-9a-f-]{8,64}$/.test(node)){node=require('crypto').randomUUID();try{fs.writeFileSync(nodePath,JSON.stringify({node}));}catch{}}
  function save(){try{const temp=cursorPath+'.tmp';fs.writeFileSync(temp,JSON.stringify(cursor));fs.renameSync(temp,cursorPath);}catch(error){console.error('Remote cursor save failed: '+error.message);}}
  const boardCache=new Map();
  async function collectStatusBoards(hub,rooms){
    const out=[];
    for(const room of rooms){
      const hit=boardCache.get(room);
      if(hit&&Date.now()-hit.at<20000){out.push(hit.value);continue;}
      try{
        const value=await request(hub.url+'/tool',post({Authorization:'Bearer '+hub.token},{action:'status_board',room,compact:true}));
        boardCache.set(room,{at:Date.now(),value});out.push(value);
      }catch{if(hit)out.push(hit.value);}
    }
    return out;
  }
  let acknowledged=[],lastError='',lastSyncKey='',lastHeartbeat=0,lastUrgentKey='';
  let retryJobPushAt=0;
  let consecutiveFailures=0;
  const controlResults=new Map();
  console.log('Remote relay enabled. Room selection is controlled in Agent Room.');
  while(true){
    let waitMs=2000;
    try{
      const hub=readHub();
      const state=await request(hub.url+'/state?share=1&limit=1000',{headers:{Authorization:'Bearer '+hub.token}});
      if(roomName&&!initialRoom){
        const matches=state.rooms.filter(room=>room.name===roomName||room.id===roomName);
        if(matches.length!==1){console.error('Choose exactly one room by its name or ID.');process.exitCode=1;return;}
        initialRoom=matches[0].id;
        initialSince=state.messages.reduce((seq,message)=>message.room===initialRoom?Math.max(seq,message.seq):seq,0);
      }
      const selection=state.remoteConfigured?state.remoteRooms:initialRoom?[{room:initialRoom,since:initialSince}]:[];
      const allowed=new Set(selection.map(item=>item.room));
      const rooms=state.rooms.filter(room=>allowed.has(room.id)).map(({id,name})=>({id,name}));
      const floors=new Map(selection.map(x=>[x.room,Math.max(x.since,cursor[key(x.room)]||0)]));
      const recentSeqs=new Set(state.messages.filter(m=>allowed.has(m.room)).slice(-40).map(m=>m.seq));
      const deliveries=(state.deliveries||[])
        .filter(d=>recentSeqs.has(d.seq)&&(d.priority>0||['queued','working','submitting','accepted','ranking','coordination_wait','coordination_speaking'].includes(d.state)))
        .map(({seq,member,name,state:st,priority})=>({seq,member,name,state:st,priority}));
      const snapshot={
        updateProgress:state.updateProgress?.phase==='running'?{phase:'running'}:null,
        members:(state.members||[]).filter(m=>allowed.has(m.room)&&m.state!=='disconnected').map(({id,room,name,state:st,provider,model,paused,busy,progress,conflict,cliError,effort,role,parent,permission,permission_profile,waitJob,waitNote,waitLabel})=>({id,room,name,state:st,provider,model,paused,busy,progress,conflict,cliError,effort,role,parent,waitJob:waitJob||null,waitNote:waitNote||null,waitLabel:waitLabel||null,permission:permission||permission_profile||'dev'})),
        questions:(state.questions||[]).filter(q=>allowed.has(q.room)),
        importantNotices:(state.importantNotices||[]).filter(n=>allowed.has(n.room)&&(!n.seq||n.seq>selection.find(x=>x.room===n.room).since)),
        approvals:(state.approvals||[]).filter(a=>allowed.has(a.room)).map(({id,room,name,tool,input,rule,created})=>({id,room,name,tool,input:String(input||'').slice(0,800),rule:rule||null,created})),
        // 원격 작업 카드 격자는 협업 작업(jobs)과 일반 작업 카드(tasks)를 함께 그린다(seq 6174). 끝난 카드는 24시간까지만 보낸다.
        tasks:(state.tasks||[]).filter(t=>allowed.has(t.room)&&(t.status!=='done'||Date.now()-Date.parse(t.updated||0)<86400000)).slice(-60)
          .map(({id,room,title,status,owner,owner_name,next,done_when,files,summary,verifier,verifier_name,parent_task,updated,execution_state,execution_reason,job_seq})=>({id,room,title,status,owner,owner_name,next:String(next||'').slice(0,600),done_when,files,summary:String(summary||'').slice(0,600),verifier,verifier_name,parent_task,updated,execution_state,execution_reason,job_seq})),
        deliveries,
        deliveryHistory:(state.deliveryHistory||[]).filter(h=>state.messages.some(m=>m.seq===h.seq&&allowed.has(m.room)&&isPublicMessage(m)&&!m.retracted&&m.seq>selection.find(x=>x.room===m.room).since)),
        desktops:state.mesh?.enabled&&allowed.has(state.mesh.room)?{room:state.mesh.room,host:state.mesh.hostNodeId,tasks:(state.tasks||[]).filter(t=>t.room===state.mesh.room&&t.status!=='done').slice(0,40).map(({id,title,next,owner_node,status,revision})=>({id,title,next,owner_node,status,revision})),nodes:state.mesh.nodes.map(({node_id,label,last_seen,report})=>({node_id,label,last_seen,report}))}:null,
        userLabel:state.appSettings?.userLabel||'사용자',
        limits:state.limits||{},
        serviceStatus:state.serviceStatus||{},
        quotaNotices:(state.quotaNotices||[]).filter(n=>(n.rooms||[n.room]).some(room=>allowed.has(room))),
        ranking:(state.ranking||[]).filter(r=>allowed.has(r.room)).map(({room,enabled,mode,main_member,exec_supervisor,decision_lead,supervisor,folded,attached})=>({room,enabled,mode,main_member,exec_supervisor:exec_supervisor||null,decision_lead:decision_lead||null,...(mode==='supervised'?{supervisor,folded:(folded||[]).slice(-60),attached}:{})})),
        workModes:state.rooms.filter(room=>allowed.has(room.id)).map(({id,work_mode,project_horizon})=>({room:id,workMode:work_mode==='chat'?'chat':'dev',projectHorizon:project_horizon||null})),
        // Direct (LAN/tunnel) links so the signed-in phone page can switch to the PC path without manual pasting.
        directLinks:(state.remoteSync?.directUrls||[]).map(({label,url})=>({label,url})).slice(0,6),
        controlResults:[...controlResults.values()].filter(item=>item.room===null||allowed.has(item.room)),
        // Collaborative jobs (same shape as /state.jobs). The Site shows the card and sends the job_done push on summarySeq.
        jobs:(state.jobs||[]).filter(j=>allowed.has(j.room)).slice(0,40),
        // 전체 현황 축소본(방마다 요청 한 줄씩). 허브가 만든 것을 그대로 올리고, 실패하면 이전 값을 유지한다.
        statusBoards:await collectStatusBoards(hub,[...allowed])
      };
      const messages=state.messages.filter(m=>allowed.has(m.room)&&m.seq>floors.get(m.room));
      const syncKey=JSON.stringify({rooms,snapshot});
      const stateChanged=syncKey!==lastSyncKey;
      const urgentKey=JSON.stringify([snapshot.approvals,snapshot.questions,snapshot.importantNotices,snapshot.controlResults]);
      const urgentChanged=urgentKey!==lastUrgentKey;
      const anyBusy=snapshot.members.some(m=>m.busy)||snapshot.approvals.length>0;
      // While the phone is talking to the PC directly (seen in the last 30s), the Site is only a backup:
      // skip status-only uploads and send a heartbeat once a minute. New messages still go up immediately.
      const directQuiet=Date.now()-(state.directSeenAt||0)<30000;
      const heartbeatDue=Date.now()-lastHeartbeat>=(directQuiet?60000:15000);
      const retryJobPush=retryJobPushAt>0&&Date.now()>=retryJobPushAt;
      if(!retryJobPush&&(!stateChanged||(directQuiet&&!urgentChanged))&&!messages.length&&!acknowledged.length&&!heartbeatDue){
        await wait(anyBusy?2000:5000);
        continue;
      }
      const payloadMeta=stateChanged||retryJobPush
        ?{rooms,legacyRoom:initialRoom,acknowledged,snapshot,node}
        :{rooms,legacyRoom:initialRoom,acknowledged,heartbeat:true,node};
      const {batch,body}=buildRelayBatch(messages,payloadMeta);
      const response=await request(relay,post(headers,body));
      if(response.retryJobPush===true)retryJobPushAt=Date.now()+30000;
      else if(payloadMeta.snapshot)retryJobPushAt=0;
      lastSyncKey=syncKey;
      lastUrgentKey=urgentKey;
      lastHeartbeat=Date.now();
      waitMs=(anyBusy||batch.length>0||acknowledged.length>0||response.commands.length>0)?2000:5000;
      acknowledged=[];
      for(const item of batch)cursor[key(item.room)]=item.seq;
      if(batch.length)save();
      for(const command of response.commands){
        let ctrl=null;
        if(typeof command.text==='string'&&command.text.startsWith('{"__control":true,')){
          try{ctrl=JSON.parse(command.text);}catch{}
        }
        if(ctrl?.__control){
          if(!controlResults.has(command.id)){
            let ok=false;
            if(ctrl.control==='create'||allowed.has(command.room)){
              try{
                const allowedControls=['approval_decide','retry_agent','pause_agent','lock_agent','room_ranking','create','rename_room','edit_agent','set_work_mode','answer_question','dismiss_question','ack_important','new_agent','set_agent_parent','cleanup_units'];
                if(!allowedControls.includes(ctrl.control))throw Object.assign(Error('Unsupported control'),{status:400});
                const {control,name,id,answer,allow,always,participant,paused,locked,enabled,mode,mainMember,execSupervisor,decisionLead,model,effort,role,workMode,provider,parent,permission}=ctrl;
                const result=await request(hub.url+'/tool',post({Authorization:'Bearer '+hub.token},{action:'remote_control',room:command.room,control,name,id,answer,allow,always,participant,paused,locked,enabled,mode,mainMember,execSupervisor,decisionLead,model,effort,role,workMode,provider,parent,permission,request:command.id}));
                ok=result.scheduled?'scheduled':true;
              }catch(error){if(error.status!==400&&error.status!==403)throw error;}
            }
            controlResults.set(command.id,{id:command.id,room:command.room,ok});
            if(controlResults.size>80)controlResults.delete(controlResults.keys().next().value);
          }
          acknowledged.push(command.id);
          continue;
        }
        if(!allowed.has(command.room))continue;
        let msgText=command.text, attachments=[];
        if(typeof command.text==='string'&&command.text.startsWith('{"__msg":true,')){
          try{const parsed=JSON.parse(command.text);msgText=String(parsed.text||'');attachments=Array.isArray(parsed.attachments)?parsed.attachments:[];}catch{}
        }
        try{
          await request(hub.url+'/tool',post({Authorization:'Bearer '+hub.token,'x-agent-room-remote-message':'1'},{action:'remote_user_message',room:command.room,request:command.id,text:msgText,attachments}));
        }catch(error){
          // A message the hub rejects (4xx) must not block every later message: report it and move on.
          // Network/5xx errors still stop here so the same command is retried on the next cycle.
          if(!(error.status>=400&&error.status<500))throw error;
          controlResults.set(command.id,{id:command.id,room:command.room,ok:false,kind:'message',error:'PC가 이 메시지를 받지 못했어요 (HTTP '+error.status+')'});
          if(controlResults.size>80)controlResults.delete(controlResults.keys().next().value);
          console.error('Remote message rejected by hub: HTTP '+error.status);
        }
        acknowledged.push(command.id);
      }
      try{const alive=path.join(localDir,'remote-alive.json');fs.writeFileSync(alive+'.tmp',JSON.stringify({pid:process.pid,site:site.origin,at:Date.now(),siteVersion:response.siteVersion}));fs.renameSync(alive+'.tmp',alive);}catch{}
      consecutiveFailures=0;
      if(lastError){console.log('Remote sync restored.');lastError='';}
    }catch(error){
      consecutiveFailures=Math.min(consecutiveFailures+1,5);
      waitMs=Math.min(30000,2000*2**(consecutiveFailures-1));
      if(error.message!==lastError){console.error('Remote sync paused: '+error.message);lastError=error.message;}
    }
    await wait(waitMs);
  }
}
if(require.main===module)main().catch(error=>{console.error(error.message);process.exitCode=1;});
module.exports={buildRelayBatch,classifyEventKind};

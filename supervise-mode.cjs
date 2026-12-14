'use strict';
// '관리자가 맡겨 관리함' (room_ranking.mode='supervised'): 사용자 지시는 관리자에게만 가고, 관리자가 일꾼에게 맡기고
// 검증한다. 허브(hub.cjs)에는 훅만 두고 규칙은 여기에 모은다.
const {randomUUID}=require('node:crypto');

const STALL_MS=Number(process.env.AGENT_ROOM_STALL_MS)||20*60*1000;
const FAIL_LIMIT=2;
// 자동 관리자 우선순위 표. 안의 이름은 동순위이며 표에 없는 에이전트는 마지막 순위다.
// JSON 배열/배열 형식(예: [["오퍼스 5.5"],["네온 4"],["소네트 5.5","수소 4"]])으로 덮어쓸 수 있다.
const DEFAULT_SUPERVISOR_PRIORITY=[['오퍼스 5.5'],['네온 4'],['소네트 5.5','수소 4']];
let SUPERVISOR_PRIORITY=DEFAULT_SUPERVISOR_PRIORITY;
try{
  const configured=JSON.parse(process.env.AGENT_ROOM_SUPERVISOR_PRIORITY||'null');
  if(Array.isArray(configured)){
    const tiers=configured.map(item=>Array.isArray(item)?item:[item]).map(tier=>tier.filter(name=>typeof name==='string'&&name.trim()).map(name=>name.trim())).filter(tier=>tier.length);
    if(tiers.length)SUPERVISOR_PRIORITY=tiers;
  }
}catch{}

// @arch 03#관리자가-맡겨-관리하는-방
// 담당 추천에 쓰는 모델별 기본 성능 점수와 성격(에이전트에 역할이 적혀 있으면 역할이 성격을 대신한다).
const MODEL_TRAITS=[
  [/fable/i,32,'가장 어려운 설계·판단'],[/opus/i,30,'복잡한 설계·여러 파일 통합'],[/sonnet/i,22,'균형 구현·화면·리팩터링'],
  [/haiku/i,10,'빠른 국소 수정·확인'],[/sol/i,24,'백엔드·프로토콜·회귀 검증'],[/terra/i,18,'구현·시험'],[/luna/i,10,'가벼운 조사·정리'],
  [/gemini.*pro/i,22,'긴 맥락 대조·조사'],[/gemini|flash/i,12,'문서·조사·병렬 작업']
];
const traitsOf=model=>MODEL_TRAITS.find(([re])=>re.test(model||''))||[null,15,'일반 작업'];
const words=text=>[...new Set(String(text||'').toLowerCase().split(/[^\p{L}\p{N}_.-]+/u).filter(w=>w.length>=2)
  // 조사 한 글자가 붙은 한국어 낱말도 맞춰지도록 마지막 글자를 뗀 꼴을 함께 본다.
  .map(w=>/^[가-힣]{3,}$/.test(w)?w.slice(0,-1):w))];

function createSuperviseMode({db,one,all,run,storeMessage,quotaExhausted,notify,splitTagLines,agentInfo=()=>({})}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS supervise_questions(seq INTEGER PRIMARY KEY, room TEXT NOT NULL, worker TEXT NOT NULL,
      question TEXT NOT NULL, escalated INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS supervise_trouble(key TEXT PRIMARY KEY, room TEXT NOT NULL, fails INTEGER NOT NULL DEFAULT 0,
      notified INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS supervise_attach(room TEXT PRIMARY KEY, worker TEXT NOT NULL, reason TEXT NOT NULL, since TEXT NOT NULL);
  `);
  const config=room=>one('SELECT mode,main_member FROM room_ranking WHERE room=?',room);
  const isSupervised=room=>config(room)?.mode==='supervised';
  const nameOf=id=>one('SELECT name FROM members WHERE id=?',id)?.name||id;
  const candidates=room=>all(`SELECT m.id,m.name,m.parent,c.provider FROM members m JOIN cli_sessions c ON c.member=m.id
    WHERE m.room=? AND m.state='approved' AND m.paused=0 AND COALESCE(m.sub_kind,'resident')<>'task' ORDER BY m.rowid`,room);

  // @arch 03#관리자가-맡겨-관리하는-방
  function supervisor(room){
    const cfg=config(room);
    if(cfg?.mode!=='supervised')return null;
    const usable=candidates(room).filter(c=>!quotaExhausted(c.id));
    const chosen=usable.find(c=>c.id===cfg.main_member);
    if(chosen)return chosen;
    const rank=new Map(SUPERVISOR_PRIORITY.flatMap((tier,index)=>tier.map(name=>[name,index])));
    return usable.slice().sort((a,b)=>(rank.get(a.name)??Number.MAX_SAFE_INTEGER)-(rank.get(b.name)??Number.MAX_SAFE_INTEGER))[0]||null;
  }
  const isSupervisor=(room,id)=>supervisor(room)?.id===id;
  const workers=(room,boss)=>candidates(room).filter(c=>c.id!==boss);

  // 사용자에게 직접 붙인 담당(핑퐁). 담당이 멈추거나 한도가 끝나면 연결은 무시되고 관리자가 다시 받는다.
  // @arch 03#관리자가-맡겨-관리하는-방
  function attached(room){
    const boss=supervisor(room);
    if(!boss)return null;
    const row=one('SELECT worker,reason FROM supervise_attach WHERE room=?',room);
    const worker=row&&workers(room,boss.id).find(c=>c.id===row.worker&&!quotaExhausted(c.id));
    return worker?{id:worker.id,name:worker.name,reason:row.reason}:null;
  }
  const isAttached=(room,id)=>attached(room)?.id===id;

  // 담당 추천: 비슷한 일을 맡은 적(맥락), 최근에 일함(캐시), 모델 성능·성격, 남은 한도, 바쁨. 고르는 것은 관리자다.
  // @arch 03#담당-추천
  function recommend(room,requestText,boss=supervisor(room)?.id,now=Date.now()){
    const wanted=words(requestText);
    return workers(room,boss).map(c=>{
      const info=agentInfo(c.id)||{}, [,power,trait]=traitsOf(info.model), character=info.role||trait;
      const reasons=[];
      let score=power;
      const related=all('SELECT title,next,files FROM handoff_tasks WHERE room=? AND owner=? ORDER BY id DESC LIMIT 30',room,c.id).filter(t=>{
        const past=(t.title+' '+t.next+' '+(t.files||'')).toLowerCase();
        const hit=wanted.filter(w=>past.includes(w));
        return hit.length>=2||hit.some(w=>/\.[a-z]{2,4}$/.test(w));
      }).length;
      if(related){score+=Math.min(3,related)*10;reasons.push('비슷한 작업 '+related+'건 맡음');}
      const last=one('SELECT created FROM messages WHERE room=? AND author=? AND retracted=0 ORDER BY seq DESC LIMIT 1',room,c.id)?.created;
      if(last&&now-Date.parse(last)<3600000){score+=10;reasons.push('최근에 일해 맥락·캐시가 남음');}
      if(wanted.some(w=>character.toLowerCase().includes(w))){score+=10;reasons.push('성격이 요청과 맞음');}
      if(info.quotaPct==null){score+=10;reasons.push('한도 모름');}
      else{score+=info.quotaPct<=10?-30:Math.round(info.quotaPct/5);reasons.push('한도 '+info.quotaPct+'%');}
      const open=one("SELECT COUNT(*) AS n FROM handoff_tasks WHERE room=? AND owner=? AND status='open'",room,c.id).n;
      if(info.busy){score-=20;reasons.push('지금 작업 중');}else reasons.push('쉬는 중');
      if(open){score-=open*5;reasons.push('열린 작업 '+open+'건');}
      reasons.push(character);
      return {id:c.id,name:c.name,score,reasons};
    }).sort((a,b)=>b.score-a.score);
  }

  // @arch 03#관리자가-맡겨-관리하는-방
  function policy(room,participant,requestText=''){
    const boss=supervisor(room);
    if(!boss)return '';
    const pair=attached(room);
    if(boss.id===participant){
      const team=workers(room,boss.id).map(c=>c.name);
      const ranked=recommend(room,requestText,boss.id).slice(0,6).map((r,i)=>(i+1)+') '+r.name+' '+r.score+'점 — '+r.reasons.join(', '));
      return ' Room structure mode: supervised. You are the MANAGER; user messages come only to you. Workers: '+JSON.stringify(team)+'. '
        +'Decide scope, order, done criteria and file scope, then hand work to workers with the room tool delegate (it accepts any worker in this room; without the tool use [[DELEGATE:name|task|file scope (or -)|done criteria]]). Give distinct file scopes. '
        +'Do small things yourself. Verify every worker result against evidence (test output, diff, screen) before accepting it: put [[HANDOFF_COMPLETE:id]] only after you checked, otherwise tell the worker what to fix. '
        +'Worker questions arrive to you first: answer them yourself, and use ask_user only when the user must decide (then pass the answer on). '
        +'Report to the user once, as a short summary of what was verified. '
        +'To have several workers discuss and then carry out one task together, delegate with names (several worker names; tag form [[DELEGATE:A+B|task|files|done]]). '
        +'To change or cancel a task you already handed out, use revise_task (tag form [[REVISE:id|new instruction or -|files or -|done or -|new owner or -]], [[CANCEL_TASK:id|reason]]). '
        +'When the user needs to go back and forth on something (checking, trying, adjusting), attach one worker to the user with attach_user ([[ATTACH:name|what to handle]]) so you stay free; the user then talks to that worker until release_user ([[DETACH:summary]]). '
        +(pair?'Currently attached to the user: '+pair.name+' ('+pair.reason+'). ':'')
        +(ranked.length?'Assignee suggestions for this request (context, cache, model, quota, load — you decide): '+ranked.join(' | '):'');
    }
    if(pair?.id===participant)return ' Room structure mode: supervised. The manager '+JSON.stringify(boss.name)+' attached you to the user: the user\'s messages now come to you. Work on it with the user directly (ask_user is allowed): '+pair.reason+'. When it is finished, call release_user with a short summary ([[DETACH:summary]]) so the manager takes over again.';
    return ' Room structure mode: supervised. The manager is '+JSON.stringify(boss.name)+'. Do only the work the manager gave you. '
      +'Keep interim notes short and explain once, in your final report, with evidence. Do not ask the user directly: ask_user goes to the manager, who answers or asks the user.';
  }

  const queue=(seq,member)=>run(`INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,'queued',1)
    ON CONFLICT(seq,member) DO UPDATE SET state='queued',priority=1`,seq,member);

  // A worker's question card becomes a message to the manager. Returns false when it should stay a user card.
  // @arch 03#관리자가-맡겨-관리하는-방
  function interceptQuestion(room,participant,question,options,inputSeq,details=''){
    const boss=supervisor(room);
    if(!boss||boss.id===participant||isAttached(room,participant))return false;
    // A private conversation the user started with this agent stays private.
    const input=inputSeq?one('SELECT author,recipient FROM messages WHERE seq=?',inputSeq):null;
    if(input?.recipient===participant&&String(input.author).startsWith('human:'))return false;
    if(one('SELECT 1 FROM supervise_questions WHERE room=? AND worker=? AND question=? AND done=0',room,participant,question))return true;
    const body='[일꾼 질문 → '+boss.name+'] '+question+(details?'\n'+details:'')+(options.length?'\n보기: '+options.join(' / '):'')
      +'\n(답을 쓰면 '+nameOf(participant)+'에게 전달돼 이어서 일합니다.)';
    const root=inputSeq?one('SELECT relay_root FROM messages WHERE seq=?',inputSeq)?.relay_root??inputSeq:null;
    const seq=storeMessage(room,participant,body,root,null,'supervise-question:'+randomUUID());
    run('INSERT INTO supervise_questions(seq,room,worker,question) VALUES(?,?,?,?)',seq,room,participant,question);
    queue(seq,boss.id);
    return true;
  }

  // Called after an agent's reply was posted (inside the reply transaction).
  // @arch 03#관리자가-맡겨-관리하는-방
  function afterReply({room,participant,input,seq,asked,endTag,completed}){
    const boss=supervisor(room);
    if(!boss||endTag==='CONTINUE')return;
    if(boss.id===participant){
      // Questions this manager has actually received (a live-injected one too) are answered by this reply.
      const pending=all(`SELECT q.seq,q.worker,q.escalated FROM supervise_questions q JOIN deliveries d ON d.seq=q.seq AND d.member=?
        WHERE q.room=? AND q.done=0 AND d.state<>'queued'`,participant,room);
      const userAnswered=String(input?.request||'').startsWith('answer-question:');
      for(const item of pending){
        if(asked){run('UPDATE supervise_questions SET escalated=1 WHERE seq=?',item.seq);continue;}
        if(item.escalated&&!userAnswered)continue;
        if(one("SELECT 1 FROM members WHERE id=? AND state='approved' AND paused=0",item.worker))queue(seq,item.worker);
        run('UPDATE supervise_questions SET done=1 WHERE seq=?',item.seq);
      }
      return;
    }
    // A worker's report on manager-given work wakes the manager, unless a verification request already did.
    // The attached worker is talking with the user; release_user is what brings the manager back.
    if(asked||completed||!input||isAttached(room,participant))return;
    if(input.author===boss.id||/^(?:delegation|handoff-run):/.test(input.request||''))queue(seq,boss.id);
  }

  // Verifier of a task in a supervised room is the manager, whatever the card says.
  function verifierFor(room,owner){
    const boss=supervisor(room);
    return boss&&owner&&owner!==boss.id?boss.id:null;
  }

  const peer=(room,boss,ref)=>workers(room,boss).find(c=>c.id===ref||c.name===ref);
  const send=(room,author,body,member,root,kind)=>{
    const seq=storeMessage(room,author,body,root,null,'supervise-'+kind+':'+randomUUID());
    queue(seq,member);
    notify();
    return seq;
  };
  const managerOnly=(room,actor)=>{
    const boss=supervisor(room);
    if(boss?.id!==actor)throw Error('관리자만 할 수 있어요.');
    return boss;
  };

  // 맡긴 작업 고치기·취소. 아직 시작하지 않은 옛 지시는 거두고, 담당은 다음 턴에 바뀐 내용을 받는다.
  // @arch 03#맡긴-작업-고치기
  function reviseTask(room,actor,{id,task,files,doneWhen,to,cancel,reason},root=null){
    const boss=managerOnly(room,actor);
    const row=one('SELECT * FROM handoff_tasks WHERE id=? AND room=?',Number(id),room);
    if(!row)throw Error('이 방에 없는 작업이에요: #'+id);
    if(row.status==='done')throw Error('이미 끝난 작업이에요: #'+row.id);
    const keep=(value,old)=>value&&value!=='-'?String(value).slice(0,2000):old;
    const next=keep(task,row.next), nextFiles=keep(files,row.files||''), nextDone=keep(doneWhen,row.done_when||'');
    let owner=row.owner;
    if(!cancel&&to&&to!=='-'){
      const target=peer(room,boss.id,to);
      if(!target)throw Error('맡길 에이전트를 찾지 못했어요: '+to);
      owner=target.id;
    }
    if(!cancel&&next===row.next&&nextFiles===(row.files||'')&&nextDone===(row.done_when||'')&&owner===row.owner)throw Error('바꿀 내용이 없어요.');
    if(row.owner)run("UPDATE deliveries SET state='context_only',priority=0 WHERE member=? AND state='queued' AND seq IN (SELECT seq FROM messages WHERE room=? AND (body LIKE ? OR body LIKE ?))",
      row.owner,room,'[작업 #'+row.id+' %','%작업 #'+row.id+' 위임 수락]%');
    const history=(action,note)=>run('INSERT INTO handoff_history(task,action,actor,note,created) VALUES(?,?,?,?,?)',row.id,action,actor,note,new Date().toISOString());
    const rootSeq=row.job_seq??root;
    if(cancel){
      const title=row.title.startsWith('[취소] ')?row.title:('[취소] '+row.title).slice(0,120);
      run("UPDATE handoff_tasks SET title=?,status='done',offered_to=NULL,revision=revision+1,updated=? WHERE id=?",title,new Date().toISOString(),row.id);
      history('handoff_cancel',String(reason||''));
      if(row.owner&&row.owner!==boss.id)send(room,boss.id,'[작업 #'+row.id+' 취소] 이 작업은 더 하지 마세요.'+(reason?' 이유: '+reason:''),row.owner,rootSeq,'task');
      return {id:row.id,cancelled:true};
    }
    const title=next===row.next?row.title:next.slice(0,120);
    run("UPDATE handoff_tasks SET title=?,next=?,files=?,done_when=?,owner=?,verifier=?,offered_to=NULL,status='open',revision=revision+1,updated=? WHERE id=?",
      title,next,nextFiles,nextDone,owner,owner===boss.id?null:boss.id,new Date().toISOString(),row.id);
    history('handoff_revise',[owner!==row.owner&&'담당 변경',next!==row.next&&'지시 변경',nextFiles!==(row.files||'')&&'범위 변경',nextDone!==(row.done_when||'')&&'완료 기준 변경'].filter(Boolean).join(' · '));
    if(owner!==row.owner&&row.owner&&row.owner!==boss.id)send(room,boss.id,'[작업 #'+row.id+' 회수] 이 작업은 '+nameOf(owner)+'에게 옮겼어요. 더 하지 마세요.',row.owner,rootSeq,'task');
    if(owner&&owner!==boss.id){
      const seq=send(room,boss.id,'[작업 #'+row.id+(owner===row.owner?' 변경':' 위임')+'] '+next+'\n담당 범위: '+(nextFiles||'-')+'\n완료 기준: '+(nextDone||'-')+'\n이전 지시 대신 이 내용으로 하고, 끝나면 [[HANDOFF_COMPLETE:'+row.id+']]로 검증을 요청하세요.',owner,rootSeq,'task');
      run('UPDATE handoff_tasks SET execution_seq=?,execution_member=? WHERE id=?',seq,owner,row.id);
    }
    return {id:row.id,owner:nameOf(owner)};
  }

  // @arch 03#담당-붙이기
  function attach(room,actor,{name,reason},root=null){
    const boss=managerOnly(room,actor);
    const target=peer(room,boss.id,String(name||'').trim());
    if(!target||quotaExhausted(target.id))throw Error('붙일 수 있는 에이전트가 아니에요: '+name);
    const what=String(reason||'').trim().slice(0,1000);
    if(!what)throw Error('무엇을 맡길지 적어 주세요.');
    run('INSERT INTO supervise_attach(room,worker,reason,since) VALUES(?,?,?,?) ON CONFLICT(room) DO UPDATE SET worker=excluded.worker,reason=excluded.reason,since=excluded.since',room,target.id,what,new Date().toISOString());
    send(room,boss.id,'[담당 연결] 지금부터 '+target.name+'에게 직접 말씀하시면 돼요. 끝나면 관리자에게 돌아옵니다(바로 돌리려면 /관리자).\n맡은 일: '+what,target.id,root,'attach');
    return {name:target.name};
  }
  // actor: 붙은 담당, 관리자, 또는 사용자(null). 담당이 끝냈다고 하면 관리자를 깨운다.
  // @arch 03#담당-붙이기
  function release(room,actor,summary='',root=null){
    const row=one('SELECT worker FROM supervise_attach WHERE room=?',room);
    if(!row){if(actor)throw Error('붙어 있는 담당이 없어요.');return false;}
    const boss=supervisor(room)?.id;
    if(actor&&actor!==row.worker&&actor!==boss)throw Error('붙은 담당이나 관리자만 끝낼 수 있어요.');
    run('DELETE FROM supervise_attach WHERE room=?',room);
    if(actor===row.worker&&boss)send(room,actor,'[담당 연결 끝] '+(String(summary||'').trim().slice(0,2000)||'맡은 대화를 마쳤어요.'),boss,root,'release');
    notify();
    return true;
  }

  // room 도구가 없는 에이전트용 태그. 처리한 줄은 답에서 빼고, 실패는 답 앞에 알린다.
  function applyTags(text,room,participant,root=null){
    if(!supervisor(room))return text;
    const failures=[];
    const body=splitTagLines(text,line=>{
      const tag=line.match(/^ {0,3}\[\[(REVISE|CANCEL_TASK|ATTACH|DETACH)(?::((?:[^\]\r\n]|\](?!\]))*))?\]\][ \t]*$/);
      if(!tag)return false;
      const [a,b,c,d,e]=String(tag[2]||'').split('|').map(s=>s.trim());
      try{
        if(tag[1]==='REVISE')reviseTask(room,participant,{id:a,task:b,files:c,doneWhen:d,to:e},root);
        else if(tag[1]==='CANCEL_TASK')reviseTask(room,participant,{id:a,cancel:true,reason:b},root);
        else if(tag[1]==='ATTACH')attach(room,participant,{name:a,reason:b},root);
        else release(room,participant,tag[2],root);
      }catch(error){failures.push(tag[1]+' 실패 · '+error.message);}
      return true;
    }).trim();
    return failures.length?failures.join('\n')+(body?'\n\n'+body:''):body;
  }

  function tellManager(room,boss,text){
    const system='system:supervise:'+room;
    run("INSERT OR IGNORE INTO members(id,room,name,state) VALUES(?,?,?,'human')",system,room,'관리 알림');
    queue(storeMessage(room,system,text),boss.id);
    notify();
  }
  const openTask=(room,worker)=>one("SELECT id,title FROM handoff_tasks WHERE room=? AND owner=? AND status='open' ORDER BY id DESC LIMIT 1",room,worker);
  function trouble(room,participant,inputSeq){
    const task=openTask(room,participant);
    const key=task?'task:'+task.id:'seq:'+(inputSeq??0)+':'+participant;
    run('INSERT OR IGNORE INTO supervise_trouble(key,room) VALUES(?,?)',key,room);
    return {task,key,row:one('SELECT fails,notified FROM supervise_trouble WHERE key=?',key),
      label:task?'작업 #'+task.id+' "'+task.title+'"':'요청 #'+(inputSeq??'?')};
  }
  // @arch 03#관리자가-맡겨-관리하는-방
  function noteFailure(room,participant,inputSeq){
    const boss=supervisor(room);
    if(!boss||boss.id===participant)return;
    const t=trouble(room,participant,inputSeq);
    run('UPDATE supervise_trouble SET fails=fails+1 WHERE key=?',t.key);
    if(t.row.notified||t.row.fails+1<FAIL_LIMIT)return;
    run('UPDATE supervise_trouble SET notified=1 WHERE key=?',t.key);
    tellManager(room,boss,'⚠ 개입 필요: '+nameOf(participant)+'의 '+t.label+'에서 실패가 '+(t.row.fails+1)+'번 났어요. 원인을 확인하고 지시를 바꾸거나 다시 맡겨 주세요.');
  }
  // running: [{participant,room,inputSeq,lastProgress}] of turns that are still busy.
  // @arch 03#관리자가-맡겨-관리하는-방
  function checkStalls(running,now=Date.now()){
    for(const turn of running){
      const boss=supervisor(turn.room);
      if(!boss||boss.id===turn.participant||!(now-turn.lastProgress>=STALL_MS))continue;
      const t=trouble(turn.room,turn.participant,turn.inputSeq);
      if(t.row.notified)continue;
      run('UPDATE supervise_trouble SET notified=1 WHERE key=?',t.key);
      tellManager(turn.room,boss,'⚠ 개입 필요: '+nameOf(turn.participant)+'의 '+t.label+'이(가) '+Math.round((now-turn.lastProgress)/60000)+'분째 진전이 없어요. 진행 보기를 확인해 주세요.');
    }
  }

  // Room settings rows for the screens: who manages now, and which worker interim messages start folded.
  function decorate(rankingRows,messages){
    return rankingRows.map(row=>{
      if(row.mode!=='supervised')return row;
      const boss=supervisor(row.room)?.id||null;
      const pair=attached(row.room);
      const folded=boss?messages.filter(m=>m.room===row.room&&m.author!==boss&&m.author!==pair?.id&&!/^(?:human|system):/.test(m.author)&&String(m.request).startsWith('interim:')).map(m=>m.seq):[];
      return {...row,supervisor:boss,folded,attached:pair&&{id:pair.id,name:pair.name}};
    });
  }

  return {attached,isAttached,recommend,reviseTask,attach,release,applyTags,isSupervised,supervisor,isSupervisor,workers,policy,interceptQuestion,afterReply,verifierFor,noteFailure,checkStalls,decorate,STALL_MS};
}
module.exports={createSuperviseMode};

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
function createSuperviseMode({db,one,all,run,storeMessage,quotaExhausted,notify}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS supervise_questions(seq INTEGER PRIMARY KEY, room TEXT NOT NULL, worker TEXT NOT NULL,
      question TEXT NOT NULL, escalated INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS supervise_trouble(key TEXT PRIMARY KEY, room TEXT NOT NULL, fails INTEGER NOT NULL DEFAULT 0,
      notified INTEGER NOT NULL DEFAULT 0);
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

  // @arch 03#관리자가-맡겨-관리하는-방
  function policy(room,participant){
    const boss=supervisor(room);
    if(!boss)return '';
    if(boss.id===participant){
      const team=workers(room,boss.id).map(c=>c.name);
      return ' Room structure mode: supervised. You are the MANAGER; user messages come only to you. Workers: '+JSON.stringify(team)+'. '
        +'Decide scope, order, done criteria and file scope, then hand work to workers with the room tool delegate (it accepts any worker in this room; without the tool use [[DELEGATE:name|task|file scope (or -)|done criteria]]). Give distinct file scopes. '
        +'Do small things yourself. Verify every worker result against evidence (test output, diff, screen) before accepting it: put [[HANDOFF_COMPLETE:id]] only after you checked, otherwise tell the worker what to fix. '
        +'Worker questions arrive to you first: answer them yourself, and use ask_user only when the user must decide (then pass the answer on). '
        +'Report to the user once, as a short summary of what was verified.';
    }
    return ' Room structure mode: supervised. The manager is '+JSON.stringify(boss.name)+'. Do only the work the manager gave you. '
      +'Keep interim notes short and explain once, in your final report, with evidence. Do not ask the user directly: ask_user goes to the manager, who answers or asks the user.';
  }

  const queue=(seq,member)=>run(`INSERT INTO deliveries(seq,member,state,priority) VALUES(?,?,'queued',1)
    ON CONFLICT(seq,member) DO UPDATE SET state='queued',priority=1`,seq,member);

  // A worker's question card becomes a message to the manager. Returns false when it should stay a user card.
  // @arch 03#관리자가-맡겨-관리하는-방
  function interceptQuestion(room,participant,question,options,inputSeq){
    const boss=supervisor(room);
    if(!boss||boss.id===participant)return false;
    // A private conversation the user started with this agent stays private.
    const input=inputSeq?one('SELECT author,recipient FROM messages WHERE seq=?',inputSeq):null;
    if(input?.recipient===participant&&String(input.author).startsWith('human:'))return false;
    if(one('SELECT 1 FROM supervise_questions WHERE room=? AND worker=? AND question=? AND done=0',room,participant,question))return true;
    const body='[일꾼 질문 → '+boss.name+'] '+question+(options.length?'\n보기: '+options.join(' / '):'')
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
    if(asked||completed||!input)return;
    if(input.author===boss.id||/^(?:delegation|handoff-run):/.test(input.request||''))queue(seq,boss.id);
  }

  // Verifier of a task in a supervised room is the manager, whatever the card says.
  function verifierFor(room,owner){
    const boss=supervisor(room);
    return boss&&owner&&owner!==boss.id?boss.id:null;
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
      const folded=boss?messages.filter(m=>m.room===row.room&&m.author!==boss&&!/^(?:human|system):/.test(m.author)&&String(m.request).startsWith('interim:')).map(m=>m.seq):[];
      return {...row,supervisor:boss,folded};
    });
  }

  return {isSupervised,supervisor,isSupervisor,workers,policy,interceptQuestion,afterReply,verifierFor,noteFailure,checkStalls,decorate,STALL_MS};
}
module.exports={createSuperviseMode};

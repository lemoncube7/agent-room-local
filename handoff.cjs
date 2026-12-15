'use strict';
function createHandoff({db,all,one,run,member,notify,startAccepted,isLocalNode=()=>false,checkEditor=()=>{},forcedVerifier=()=>null,nodesForRoom=()=>[],captureBaseline=()=>null}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS handoff_tasks (
      id INTEGER PRIMARY KEY, room TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
      next TEXT NOT NULL, owner TEXT, offered_to TEXT, status TEXT NOT NULL,
      revision INTEGER NOT NULL, updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS handoff_room ON handoff_tasks(room,id);
    CREATE TABLE IF NOT EXISTS handoff_history (
      id INTEGER PRIMARY KEY, task INTEGER NOT NULL, action TEXT NOT NULL,
      actor TEXT NOT NULL, note TEXT NOT NULL, created TEXT NOT NULL
    );
  `);
  const hasCol=name=>all('PRAGMA table_info(handoff_tasks)').some(c=>c.name===name);
  if(!hasCol('verifier'))db.exec('ALTER TABLE handoff_tasks ADD COLUMN verifier TEXT');
  if(!hasCol('done_when'))db.exec("ALTER TABLE handoff_tasks ADD COLUMN done_when TEXT NOT NULL DEFAULT ''");
  if(!hasCol('files'))db.exec("ALTER TABLE handoff_tasks ADD COLUMN files TEXT NOT NULL DEFAULT ''");
  if(!hasCol('offered_node'))db.exec('ALTER TABLE handoff_tasks ADD COLUMN offered_node TEXT');
  if(!hasCol('owner_node'))db.exec('ALTER TABLE handoff_tasks ADD COLUMN owner_node TEXT');
  db.exec(`CREATE INDEX IF NOT EXISTS handoff_changes ON handoff_history(task,id);
    CREATE TABLE IF NOT EXISTS mesh_task_copy(room TEXT,source TEXT,task INTEGER,change_id INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(room,source,task));`);
  if(!hasCol('mesh_uid'))db.exec('ALTER TABLE handoff_tasks ADD COLUMN mesh_uid TEXT');
  if(!hasCol('mesh_run'))db.exec('ALTER TABLE handoff_tasks ADD COLUMN mesh_run TEXT');
  db.exec("UPDATE handoff_tasks SET mesh_uid=lower(hex(randomblob(16))) WHERE mesh_uid IS NULL; CREATE UNIQUE INDEX IF NOT EXISTS handoff_uid ON handoff_tasks(mesh_uid)");
  if(!hasCol('run_on_accept'))db.exec('ALTER TABLE handoff_tasks ADD COLUMN run_on_accept INTEGER NOT NULL DEFAULT 0');
  const runKey=uid=>uid.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5');
  const now=()=>new Date().toISOString();
  const fail=text=>{throw Error(text);};
  function field(value,max,required=false){
    if(typeof value!=='string'||value.length>max||required&&!value.trim())fail('Check the task title, notes, and next action.');
    return value.trim();
  }
  if(!hasCol('parent_task'))db.exec('ALTER TABLE handoff_tasks ADD COLUMN parent_task INTEGER');
  if(!hasCol('execution_seq'))db.exec('ALTER TABLE handoff_tasks ADD COLUMN execution_seq INTEGER');
  if(!hasCol('execution_member'))db.exec('ALTER TABLE handoff_tasks ADD COLUMN execution_member TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS handoff_execution ON handoff_tasks(execution_seq,execution_member)');
  // Collaborative job (협업 작업 묶음): the user request seq a task was spawned from. Tasks sharing it form one job.
  if(!hasCol('job_seq'))db.exec('ALTER TABLE handoff_tasks ADD COLUMN job_seq INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS handoff_job ON handoff_tasks(job_seq)');
  if(!hasCol('baseline_json'))db.exec('ALTER TABLE handoff_tasks ADD COLUMN baseline_json TEXT');
  function execution(task){
    if(task.status==='done')return {...task,execution_state:'done',execution_reason:null};
    if(task.status==='verifying')return {...task,execution_state:'verifying',execution_reason:null};
    if(task.status==='offered')return {...task,execution_state:'waiting',execution_reason:'handoff_offered'};
    if(!task.execution_seq||task.owner!==task.execution_member)return task;
    const delivery=one(`SELECT d.state,m.paused,m.state AS member_state FROM deliveries d
      LEFT JOIN members m ON m.id=d.member WHERE d.seq=? AND d.member=?`,task.execution_seq,task.execution_member);
    const reason=delivery?.state??'missing_delivery';
    if(['working','submitting','accepted'].includes(reason))return {...task,execution_state:'running',execution_reason:null};
    if(reason==='queued'&&!delivery.paused&&delivery.member_state==='approved')return {...task,execution_state:'queued',execution_reason:null};
    if(reason==='answered')return {...task,execution_state:'waiting',execution_reason:'completion_pending'};
    return {...task,execution_state:'blocked',execution_reason:reason==='queued'?(delivery.paused?'paused':'unavailable'):reason};
  }
  const list=room=>(room
    ?all('SELECT * FROM handoff_tasks WHERE room=? ORDER BY id DESC LIMIT 200',room)
    :all('SELECT * FROM handoff_tasks ORDER BY id DESC')).map(execution);
  // Called inside the coordination transaction. The execution is the original room delivery.
  function recordCoordinated(room,seq,owner,next,files){
    const updated=now();
    const baseline=captureBaseline(room,owner);
    const result=run(`INSERT OR IGNORE INTO handoff_tasks(room,title,summary,next,owner,status,revision,updated,files,mesh_uid,execution_seq,execution_member,job_seq,verifier,baseline_json)
      VALUES(?,?,'',?,?,'open',1,?,?,lower(hex(randomblob(16))),?,?,?,?,?)`,room,next.slice(0,120),next,owner,updated,files,seq,owner,seq,forcedVerifier(room,owner),baseline?JSON.stringify(baseline):null);
    if(result.changes)run('INSERT INTO handoff_history(task,action,actor,note,created) VALUES(?,?,?,?,?)',Number(result.lastInsertRowid),'handoff_create','human:'+room,'coordination:'+seq,updated);
  }
  function history(id,room){
    if(!one('SELECT id FROM handoff_tasks WHERE id=? AND room=?',id,room))fail('Task is not in this room.');
    return all('SELECT action,actor,note,created FROM handoff_history WHERE task=? ORDER BY id DESC LIMIT 100',id);
  }
  function change(input,actor,room,onCreate){
    const {action}=input;
    checkEditor(room,action);
    const human=actor==='human:'+room;
    if(!one('SELECT id FROM rooms WHERE id=?',room))fail('Room not found.');
    if(!human)member(actor,room);
    if(action==='handoff_list')return {tasks:list(room)};
    if(action==='handoff_history')return {events:history(input.id,room)};
    const node=input.ownerNode===undefined?undefined:field(input.ownerNode||'',80)||null;
    if(node&&!nodesForRoom(room).some(n=>n.node_id===node))fail('The selected PC is no longer registered in this room.');
    let note=field(input.note??'',2000);
    db.exec('BEGIN IMMEDIATE');
    try{
      let id=input.id;
      let overrodeInactiveOwner=false;
      if(action==='handoff_restore'){
        if(!human)fail('Only a room owner can restore a task copy.');
        const copy=one('SELECT data FROM mesh_task_copy WHERE room=? AND source=? AND task=?',room,field(input.source,80,true),id);
        if(!copy)fail('Task copy not found.');
        const t=JSON.parse(copy.data);
        if(t.revision!==input.revision||!t.mesh_uid)fail('Refresh the task copy before restoring.');
        if(copies(room).some(other=>other.mesh_uid===t.mesh_uid&&other.revision>t.revision))fail('A newer synchronized copy is available.');
        const existing=one('SELECT id,revision FROM handoff_tasks WHERE mesh_uid=? AND room=?',t.mesh_uid,room);
        if(existing)fail('This task already exists here as #'+existing.id+'.');
        id=Number(run("INSERT INTO handoff_tasks(room,title,summary,next,done_when,files,status,revision,updated,mesh_uid) VALUES(?,?,?,?,?,?,?,?,?,?)",room,t.title,t.summary,t.next,t.done_when||'',t.files||'',t.status==='done'?'done':'open',t.revision+1,now(),t.mesh_uid).lastInsertRowid);
        note='복구 원본 '+input.source+' #'+t.id+' · 개정 '+t.revision+' · 이전 상태 '+t.status+' · 이전 담당 '+(t.owner_name||'미배정');
      }else if(action==='handoff_split'){
        const parent=one('SELECT * FROM handoff_tasks WHERE room=? AND id=?',room,input.id);
        if(!parent||parent.status!=='open'||parent.revision!==input.revision)fail('Refresh the open parent task before splitting it.');
        if(!parent.owner||(!human&&parent.owner!==actor))fail('Only the task owner can split this task.');
        const target=member(input.target,room);
        if(target.id===parent.owner)fail('Choose another participant.');
        const next=field(input.next,2000,true);
        const files=field(input.files,1000,true);
        const doneWhen=field(input.doneWhen,1000,true);
        const title=field(input.title??next.slice(0,120),120,true);
        const baseline=captureBaseline(room,target.id);
        id=Number(run(`INSERT INTO handoff_tasks(room,title,summary,next,owner,verifier,done_when,files,status,revision,updated,parent_task,offered_to,baseline_json)
          VALUES(?,?,?,?,?,?,?,?,'offered',1,?,?,?,?)`,room,title,field(input.summary??'',8000),next,parent.owner,forcedVerifier(room,target.id)??parent.owner,doneWhen,files,now(),parent.id,target.id,baseline?JSON.stringify(baseline):null).lastInsertRowid);
        run('UPDATE handoff_tasks SET revision=revision+1,updated=? WHERE id=?',now(),parent.id);
        run('INSERT INTO handoff_history(task,action,actor,note,created) VALUES(?,?,?,?,?)',parent.id,action,actor,'#'+id,now());
        notify(room,target.id,id,title,[next,'담당 범위: '+files,'완료 기준: '+doneWhen].join('\n'),1);
      }else if(action==='handoff_create'){
        const resolveMemberId=ref=>{try{return member(ref,room).id;}catch{const byName=one("SELECT id FROM members WHERE room=? AND name=? AND state='approved'",room,String(ref||'').trim());if(!byName)throw Error('Target participant is not in this room.');return byName.id;}};
        const owner=input.target?resolveMemberId(input.target):(human?null:actor);
        const verifier=forcedVerifier(room,owner)??(input.verifier?resolveMemberId(input.verifier):null);
        const doneWhen=field(input.doneWhen??'',1000);
        const files=field(input.files??'',1000);
        // Retried tool calls or repeated tags must not create the same open card twice.
        const dup=one("SELECT id FROM handoff_tasks WHERE room=? AND status<>'done' AND title=? AND next=? AND COALESCE(owner,'')=? AND COALESCE(files,'')=? AND COALESCE(done_when,'')=?",room,field(input.title,120,true),field(input.next,2000,true),owner||'',files,doneWhen);
        if(dup){db.exec('ROLLBACK');return {task:one('SELECT * FROM handoff_tasks WHERE id=?',dup.id),duplicate:true};}
        const baseline=captureBaseline(room,owner);
        id=Number(run("INSERT INTO handoff_tasks(room,title,summary,next,owner,verifier,done_when,files,status,revision,updated,baseline_json) VALUES(?,?,?,?,?,?,?,?,'open',1,?,?)",room,
          field(input.title,120,true),field(input.summary??'',8000),field(input.next,2000,true),owner,verifier,doneWhen,files,now(),baseline?JSON.stringify(baseline):null).lastInsertRowid);
        onCreate?.(id,owner);
      }else{
        const row=one('SELECT * FROM handoff_tasks WHERE id=? AND room=?',id,room);
        if(!row)fail('Task is not in this room.');
        if(row.revision!==input.revision)fail('Task changed. Reload and try again.');
        if(row.status==='done')fail('This task is complete.');
        // A managed room: the manager verifies, whatever the card says.
        const forced=forcedVerifier(room,row.owner);
        if(forced&&forced!==row.verifier){row.verifier=forced;run('UPDATE handoff_tasks SET verifier=? WHERE id=?',forced,id);}
        if(row.status==='verifying'&&!human&&row.verifier!==actor)fail('Awaiting the assigned verifier.');
        if(action==='handoff_update'&&row.status!=='open')fail('Resolve the pending handoff or verification before editing.');
        if(['handoff_accept','handoff_decline'].includes(action)){
          if(row.status!=='offered'||(!human&&row.offered_to!==actor))fail('Only the receiving participant can respond to this handoff.');
          if(action==='handoff_accept')member(row.offered_to,room);
          run("UPDATE handoff_tasks SET owner=?,owner_node=?,offered_to=NULL,offered_node=NULL,status='open' WHERE id=?",action==='handoff_accept'?row.offered_to:row.owner,action==='handoff_accept'?row.offered_node??row.owner_node:row.owner_node,id);
          if(action==='handoff_decline'&&row.parent_task&&!row.execution_seq)run("UPDATE handoff_tasks SET status='done' WHERE id=?",id);
          const destination=row.offered_node||row.owner_node;
          if(action==='handoff_accept'&&(row.parent_task||!destination||(!row.run_on_accept&&isLocalNode(destination)))){
            const seq=startAccepted?.(row,row.offered_to);
            if(seq)run('UPDATE handoff_tasks SET execution_seq=?,execution_member=? WHERE id=?',seq,row.offered_to,id);
          }
        }else{
          const isVerifier=Boolean(row.verifier&&row.verifier===actor);
          const ownerActive=Boolean(row.owner&&one("SELECT 1 FROM members WHERE id=? AND state='approved'",row.owner));
          if(!human&&row.owner!==actor&&ownerActive&&!(action==='handoff_complete'&&isVerifier))fail('Only the task owner can make this change.');
          overrodeInactiveOwner=!human&&row.owner!==actor&&!ownerActive;
          if(overrodeInactiveOwner&&action==='handoff_update')run('UPDATE handoff_tasks SET owner=? WHERE id=?',actor,id);
          if(action==='handoff_schedule'){
            if(!human||row.status!=='open'||!row.owner_node||!row.owner||row.mesh_run)fail('Assign an owner and PC to an open, unscheduled task first.');
            run('UPDATE handoff_tasks SET mesh_run=? WHERE id=?',runKey(row.mesh_uid),id);
          }else if(action==='handoff_offer'){
            if(row.status!=='open')fail('This task already has a pending handoff.');
            const target=member(input.target,room);
            if(target.id===row.owner)fail('Choose another participant.');
            const next=field(input.next??row.next,2000,true);
            run("UPDATE handoff_tasks SET offered_to=?,offered_node=?,run_on_accept=?,status='offered',next=? WHERE id=?",target.id,node??row.owner_node,human&&input.runOnAccept===true?1:0,next,id);
            notify(room,target.id,id,row.title,next,row.revision+1);
          }else if(action==='handoff_update'){
            const verifier=input.verifier===undefined?row.verifier:(input.verifier?member(input.verifier,room).id:null);
            run('UPDATE handoff_tasks SET title=?,summary=?,next=?,verifier=?,done_when=?,files=? WHERE id=?',field(input.title??row.title,120,true),
              field(input.summary??row.summary,8000),field(input.next??row.next,2000,true),verifier,field(input.doneWhen??row.done_when??'',1000),field(input.files??row.files??'',1000),id);
          }else if(action==='handoff_complete'){
            if(!['open','verifying'].includes(row.status))fail('Resolve the handoff before completing the task.');
            if(row.status==='open'&&row.verifier&&row.verifier!==row.owner&&!human&&!isVerifier){
              run("UPDATE handoff_tasks SET status='verifying' WHERE id=?",id);
              notify(room,row.verifier,id,'[검증 요청] '+row.title,row.done_when||row.next,row.revision+1);
            }else{
              run("UPDATE handoff_tasks SET status='done' WHERE id=?",id);
            }
          }else fail('Unknown handoff action.');
        }
        if(action!=='handoff_schedule')run('UPDATE handoff_tasks SET mesh_run=? WHERE id=?',action==='handoff_accept'&&row.run_on_accept&&(row.offered_node||row.owner_node)?runKey(row.mesh_uid):null,id);
        run('UPDATE handoff_tasks SET revision=revision+1,updated=? WHERE id=?',now(),id);
      }
      run('UPDATE handoff_tasks SET mesh_uid=lower(hex(randomblob(16))) WHERE id=? AND mesh_uid IS NULL',id);
      if(node!==undefined&&['handoff_create','handoff_update'].includes(action)){
        run('UPDATE handoff_tasks SET owner_node=? WHERE id=?',node,id);
        note=[note,'담당 PC: '+(node||'미지정')].filter(Boolean).join(' · ');
      }
      run('INSERT INTO handoff_history(task,action,actor,note,created) VALUES(?,?,?,?,?)',id,action,actor,(overrodeInactiveOwner?'[inactive owner override] ':'')+note,now());
      db.exec('COMMIT');
      return {task:one('SELECT * FROM handoff_tasks WHERE id=?',id)};
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  function changes(room,after=0){
    return all(`SELECT t.*,MAX(h.id) AS change_id,o.name AS owner_name,v.name AS verifier_name,p.name AS offered_name
      FROM handoff_tasks t JOIN handoff_history h ON h.task=t.id
      LEFT JOIN members o ON o.id=t.owner LEFT JOIN members v ON v.id=t.verifier LEFT JOIN members p ON p.id=t.offered_to
      WHERE t.room=? GROUP BY t.id HAVING MAX(h.id)>? ORDER BY change_id LIMIT 20`,room,after);
  }
  const copyCursor=(room,source)=>one('SELECT MAX(change_id) AS n FROM mesh_task_copy WHERE room=? AND source=?',room,source)?.n||0;
  function saveCopies(room,source,rows){
    if(!Array.isArray(rows)||rows.length>20)fail('Invalid task snapshot.');
    for(const task of rows){
      if(task.room!==room||!Number.isSafeInteger(task.id)||task.id<1||!Number.isSafeInteger(task.change_id)||task.change_id<1||!Number.isSafeInteger(task.revision)||task.revision<1)fail('Invalid task snapshot.');
      run(`INSERT INTO mesh_task_copy(room,source,task,change_id,data) VALUES(?,?,?,?,?)
        ON CONFLICT(room,source,task) DO UPDATE SET change_id=excluded.change_id,data=excluded.data
        WHERE excluded.change_id>mesh_task_copy.change_id`,room,source,task.id,task.change_id,JSON.stringify(task));
    }
  }
  function copies(room){
    const rows=room?all('SELECT source,data FROM mesh_task_copy WHERE room=? ORDER BY change_id DESC',room):all('SELECT source,data FROM mesh_task_copy ORDER BY change_id DESC');
    return rows.map(r=>({...JSON.parse(r.data),source:r.source}));
  }
  return {list,change,changes,copyCursor,saveCopies,copies,recordCoordinated};
}
module.exports={createHandoff};

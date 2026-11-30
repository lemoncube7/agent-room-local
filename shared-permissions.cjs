'use strict';
// 공유 방(N인 협업) 권한: 내 에이전트를 누가 움직일 수 있는지 판단한다. (MULTI-NODE-DESIGN.md v2 · P3)
// - 사람 메시지: 방·에이전트별 허용 참여자 목록에 있는 사람의 글만 에이전트를 실행시킨다. 나머지는 맥락으로만.
// - 다른 사람 에이전트의 호출: 발신 참여자별로 allow / deny / ask(매번 확인). ask는 승인 전까지 실행하지 않는다.
// 판단 기준은 Worker가 인증한 참여자 ID(authorId)이며, 메시지 본문의 이름·태그는 절대 쓰지 않는다.

const POLICIES=new Set(['allow','deny','ask']);

function ensureTables(db){
  db.exec(`CREATE TABLE IF NOT EXISTS shared_allow (
    room TEXT NOT NULL, member TEXT NOT NULL, participant TEXT NOT NULL,
    PRIMARY KEY(room,member,participant))`);
  db.exec(`CREATE TABLE IF NOT EXISTS shared_call_policy (
    room TEXT NOT NULL, member TEXT NOT NULL, participant TEXT NOT NULL, policy TEXT NOT NULL,
    PRIMARY KEY(room,member,participant))`);
}

// member: 내 PC의 에이전트(members.id), participant: 인증된 공유 방 참여자 ID. member='*'는 방 전체 기본값.
function setAllowed(db,room,member,participant,allowed){
  if(allowed)db.prepare('INSERT OR IGNORE INTO shared_allow(room,member,participant) VALUES(?,?,?)').run(room,member,participant);
  else db.prepare('DELETE FROM shared_allow WHERE room=? AND member=? AND participant=?').run(room,member,participant);
}
function setCallPolicy(db,room,member,participant,policy){
  if(!POLICIES.has(policy))throw Error('Invalid call policy.');
  db.prepare('INSERT INTO shared_call_policy(room,member,participant,policy) VALUES(?,?,?,?) ON CONFLICT(room,member,participant) DO UPDATE SET policy=excluded.policy').run(room,member,participant,policy);
}

// 사람 메시지로 내 에이전트를 실행해도 되는가. 나 자신(selfId)의 글은 항상 허용.
function canHumanWake(db,{room,member,authorId,selfId}){
  if(!authorId)return false;
  if(authorId===selfId)return true;
  return Boolean(db.prepare("SELECT 1 FROM shared_allow WHERE room=? AND participant=? AND member IN (?,'*')").get(room,authorId,member));
}

// 다른 참여자 에이전트의 인증된 호출 이벤트에 대한 결정: 'allow' | 'deny' | 'ask'.
// 설정이 없으면 기본은 'ask'(사용자 결정 3번: 설정에 따라, 미설정이면 묻는다). 내 에이전트끼리는 allow.
function callDecision(db,{room,member,callerParticipant,selfId}){
  if(!callerParticipant)return 'deny';
  if(callerParticipant===selfId)return 'allow';
  const row=db.prepare("SELECT policy FROM shared_call_policy WHERE room=? AND participant=? AND member IN (?,'*') ORDER BY CASE member WHEN '*' THEN 1 ELSE 0 END LIMIT 1").get(room,callerParticipant,member);
  return row?.policy||'ask';
}

// 실행 직전 한 번에 판단: {run:true} | {run:false, reason:'context'|'denied'|'needs_approval'}
function gate(db,{room,member,selfId,event}){
  if(event?.kind==='call'){
    const d=callDecision(db,{room,member,callerParticipant:event.authorId,selfId});
    if(d==='allow')return {run:true};
    if(d==='deny')return {run:false,reason:'denied'};
    return event.approved===true?{run:true}:{run:false,reason:'needs_approval'};
  }
  return canHumanWake(db,{room,member,authorId:event?.authorId,selfId})?{run:true}:{run:false,reason:'context'};
}

function listRoom(db,room){
  return {
    allow:db.prepare('SELECT member,participant FROM shared_allow WHERE room=? ORDER BY member,participant').all(room),
    calls:db.prepare('SELECT member,participant,policy FROM shared_call_policy WHERE room=? ORDER BY member,participant').all(room)
  };
}

module.exports={ensureTables,setAllowed,setCallPolicy,canHumanWake,callDecision,gate,listRoom,POLICIES};

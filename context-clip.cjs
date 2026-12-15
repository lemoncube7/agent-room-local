'use strict';
// 방 메시지를 프롬프트·도구 응답에 넣을 때 쓰는 자르기 규칙을 한곳에 모았다.
// 자른 곳에는 항상 전문을 읽는 방법을 붙인다. 조용히 잘라 에이전트가 잘린 줄 모르고 쓰는 일을 막는다.

const DEFAULT_RECENT_LIMIT = 6000;   // 가장 최근 메시지, 직전 라운드 발언, 회의 의견
const DEFAULT_OLDER_LIMIT = 1500;    // 오래된 맥락
const DEFAULT_TOOL_LIMIT = 800;      // read_messages 기본 응답(전문은 full:true)
const FULL_TOOL_LIMIT = 30000;       // read_messages full:true 응답 상한

function truncationNote(seq) {
  return seq
    ? '\n(잘림 · read_messages {"seq":' + seq + ',"full":true}로 전체 보기)'
    : '\n(잘림 · read_messages로 전체 보기)';
}

// text를 limit 글자까지 남기고 잘림 안내를 붙인다. 자르지 않았으면 원문 그대로.
// @arch 03#맥락-자르기
function clipText(text, limit, seq) {
  const source = String(text ?? '');
  if (source.length <= limit) return source;
  return source.slice(0, limit) + truncationNote(seq);
}

// 방 맥락용 자르기. recent=true면 최신·직전 발언 한도, false면 오래된 맥락 한도.
// 오래된 맥락은 코드 블록을 먼저 줄인다.
// @arch 03#맥락-자르기
function clipContext(text, recent, seq) {
  const source = recent ? String(text ?? '') : String(text ?? '').replace(/```[\s\S]*?```/g, '`[code omitted]`');
  return clipText(source, recent ? DEFAULT_RECENT_LIMIT : DEFAULT_OLDER_LIMIT, seq);
}

// 긴 명령·테스트 출력(로그)을 앞부분(헤드)과 끝부분(테일·실패 요약)으로 압축하고 원문 재조회 경로를 항상 남긴다.
// @arch 03#맥락-자르기
function clipCommandLog(text, { headLines = 12, tailLines = 18, maxChars = 4000, logRef = null, seq = null } = {}) {
  const source = String(text ?? '');
  if (source.length <= maxChars) return source;
  const lines = source.split(/\r?\n/);
  const pointer = logRef
    ? `\n(로그 요약 · 원문 전체 보기: ${logRef})`
    : truncationNote(seq);
  if (lines.length <= headLines + tailLines + 2) {
    const budget = Math.max(200, maxChars - pointer.length);
    return source.slice(0, budget) + pointer;
  }
  const head = lines.slice(0, headLines).join('\n');
  const tail = lines.slice(-tailLines).join('\n');
  const omitted = lines.length - headLines - tailLines;
  const marker = `\n... (${omitted}줄 생략 · 전체 ${lines.length}줄 / ${source.length}자) ...\n`;
  let combined = head + marker + tail;
  const budget = Math.max(240, maxChars - pointer.length);
  if (combined.length > budget) {
    const half = Math.max(80, Math.floor((budget - marker.length) / 2));
    combined = head.slice(0, half) + marker + tail.slice(-half);
  }
  return combined + pointer;
}

// 본인 소유·검증·제안 대상이 아닌 동료 작업은 한 줄 요약으로 압축하고 상세 조회(handoff_list)를 안내한다.
// @arch 03#맥락-자르기
function compactPeerTask(task) {
  if (!task || typeof task !== 'object') return '';
  const files = task.files
    ? String(task.files).split(',').map(s => s.trim()).filter(Boolean)
    : [];
  const filePart = files.length
    ? ' · files:' + files.slice(0, 3).join(',') + (files.length > 3 ? `(+${files.length - 3})` : '')
    : '';
  const title = String(task.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `#${task.id} · ${task.status || 'open'} · ${task.owner_name || 'unassigned'} · ${title}${filePart}`;
}

// 같은 세션·같은 작업 단위의 반복 턴에서는 4000자 원문 요청을 1줄 요약 + 원문 재조회 경로로 줄인다.
// @arch 03#맥락-자르기
function compactUnitBody(body, rootSeq, sameUnit = false, maxSummaryChars = 240) {
  const source = String(body || '');
  if (!sameUnit || source.length <= maxSummaryChars) return source.slice(0, 4000);
  const oneLine = source.replace(/\s+/g, ' ').trim().slice(0, maxSummaryChars);
  return `${oneLine}… (같은 작업 이어짐 · 원문 전문: read_room {"seq":${rootSeq},"full":true})`;
}

// 같은 세션·같은 작업 단위의 반복 턴에서는 이미 완료된 체크리스트 항목을 요약하고 open/dropped/unverified 항목만 전문 유지한다.
// @arch 03#맥락-자르기
function compactUnitChecklist(items, names, sameUnit = false) {
  const arr = Array.isArray(items) ? items : [];
  if (!arr.length) return '';
  const fmt = (i, n) => `${n + 1}.[${i.state}${i.reason ? ': ' + i.reason : ''}] ${i.text}${names?.get?.(i.owner) ? ' · 담당 ' + names.get(i.owner) : ''}`;
  if (!sameUnit) return arr.map(fmt).join(' | ');
  const doneIdx = [];
  const active = [];
  arr.forEach((i, n) => {
    if (i.state === 'done') doneIdx.push(n + 1);
    else active.push(fmt(i, n));
  });
  if (!doneIdx.length) return active.join(' | ');
  const doneSummary = `완료 ${doneIdx.length}건(#${doneIdx.join(',#')})`;
  return active.length ? `${doneSummary} | ${active.join(' | ')}` : doneSummary;
}

module.exports = {
  clipText,
  clipContext,
  clipCommandLog,
  compactPeerTask,
  compactUnitBody,
  compactUnitChecklist,
  truncationNote,
  DEFAULT_RECENT_LIMIT,
  DEFAULT_OLDER_LIMIT,
  DEFAULT_TOOL_LIMIT,
  FULL_TOOL_LIMIT,
};

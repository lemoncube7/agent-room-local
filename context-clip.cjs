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

module.exports = {
  clipText,
  clipContext,
  truncationNote,
  DEFAULT_RECENT_LIMIT,
  DEFAULT_OLDER_LIMIT,
  DEFAULT_TOOL_LIMIT,
  FULL_TOOL_LIMIT,
};

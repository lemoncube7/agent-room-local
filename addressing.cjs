'use strict';
// @arch 03#부른-사람만-1순위
// 사용자 글에서 "직접 부른 에이전트"와 "이야기 소재로 이름만 나온 에이전트"를 구분한다.
// #9240 "오퍼스, 아스트라는 누가 호출하는거임"에서 판정이 둘 다 1순위로 잡아 아스트라가 쓸데없이 실행됐다.
// 부른 것: 글·문장 맨 앞의 이름 + 쉼표/마침표(뒤 공백·줄끝)/야/아/님/씨/콜론("오퍼스,", "헬륨.", "테라야"), 또는 어디서든 "@이름".
// 이름은 전체 이름("아스트라 6.3")과 버전을 뗀 짧은 이름("아스트라") 둘 다 본다.

const escapeRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function nameForms(name) {
  const full = String(name || '').trim();
  const short = full.replace(/\s+[\d.]+$/, '').trim();
  return [...new Set([full, short].filter(Boolean))];
}

function mentions(body, name) {
  const text = String(body || '');
  return nameForms(name).some(n => text.includes(n));
}

function isAddressed(body, name) {
  const text = String(body || '');
  return nameForms(name).some(n => {
    const e = escapeRe(n);
    if (new RegExp('@' + e).test(text)) return true;
    // 마침표(.) 호칭("헬륨. ...")은 뒤에 공백 또는 문장 끝이 올 때만 인정한다("오퍼스 5.5가", "오퍼스.cjs" 오탐 방지).
    return new RegExp('(?:^|[\\n.!?]\\s*)\\s*' + e + '(?:\\s*\\d+(?:\\.\\d+)*)?(?:\\s*(?:,|，|야|아|님|씨|:)|\\s*\\.(?=\\s|$))', 'u').test(text);
  });
}

// people: [{id,name}] → 직접 부른 사람의 id 목록
function addressedIds(body, people) {
  return (people || []).filter(p => isAddressed(body, p.name)).map(p => p.id);
}

// 판정 AI가 버전 숫자를 뗀 짧은 이름("헬륨")이나 "@헬륨"을 돌려줘도 로스터에서 유일하게 매칭되면 ID로 해석한다.
// 같은 짧은 이름을 쓰는 후보가 둘 이상이면 모호하므로 undefined를 반환한다.
function resolveParticipantId(ref, people) {
  const v = String(ref ?? '').trim();
  if (!v || !Array.isArray(people) || !people.length) return undefined;
  const exactId = people.find(p => p.id === v);
  if (exactId) return exactId.id;
  const lower = v.toLowerCase();
  const exactName = people.find(p => p.name === v) || people.find(p => String(p.name || '').toLowerCase() === lower);
  if (exactName) return exactName.id;
  const clean = lower.replace(/^@+/, '').trim();
  if (!clean) return undefined;
  const shortHits = people.filter(p => nameForms(p.name).some(f => f.toLowerCase() === clean));
  return shortHits.length === 1 ? shortHits[0].id : undefined;
}

// 판정 결과 보정: 직접 부른 사람이 있으면 그 사람은 1순위로, 이름만 나온(부르지 않은) 사람은 0순위로 내린다.
// 이름이 안 나온 사람의 순위는 판정 결과 그대로 둔다. ranks: Map(id → rank)를 바꾸고, 바꾼 내용을 돌려준다.
function applyAddressing(ranks, body, people) {
  const addressed = addressedIds(body, people);
  const changed = { promoted: [], demoted: [] };
  if (!addressed.length) return changed;
  for (const p of people) {
    if (addressed.includes(p.id)) {
      if (ranks.get(p.id) !== 1) { ranks.set(p.id, 1); changed.promoted.push(p.id); }
    } else if (ranks.get(p.id) === 1 && mentions(body, p.name)) {
      ranks.set(p.id, 0); changed.demoted.push(p.id);
    }
  }
  return changed;
}

module.exports = { nameForms, mentions, isAddressed, addressedIds, resolveParticipantId, applyAddressing };

'use strict';
const fs = require('node:fs');
const path = require('node:path');

// @arch 06#상태-응답-줄이기
function requestTimeline(db, seq) {
  const rootSeq = Number(seq);
  if (!Number.isSafeInteger(rootSeq) || rootSeq < 1) throw Error('Invalid message seq.');
  const root = db.prepare(`
    SELECT m.seq, m.room, m.author, m.body, m.created, m.request, COALESCE(u.name, '나') AS authorName
    FROM messages m LEFT JOIN members u ON u.id = m.author
    WHERE m.seq = ? AND m.retracted = 0
  `).get(rootSeq);
  if (!root) throw Error('Message not found.');

  const related = db.prepare(`
    SELECT m.seq, m.author, m.recipient, m.request, m.body, m.created, COALESCE(u.name, m.author) AS authorName
    FROM messages m LEFT JOIN members u ON u.id = m.author
    WHERE (m.seq = ? OR m.relay_root = ?) AND m.retracted = 0
    ORDER BY m.seq
  `).all(rootSeq, rootSeq);

  const plan = db.prepare('SELECT seq, state, coordinate_mode, round, judge_note, instructions FROM reply_plans WHERE seq = ?').get(rootSeq);
  const deliveries = db.prepare(`
    SELECT d.seq, d.member, d.state, d.priority, d.skipped, m.name, c.provider, c.model
    FROM deliveries d
    JOIN messages msg ON msg.seq = d.seq
    JOIN members m ON m.id = d.member
    LEFT JOIN cli_sessions c ON c.member = d.member
    WHERE (msg.seq = ? OR msg.relay_root = ?)
    ORDER BY d.seq, d.priority
  `).all(rootSeq, rootSeq);

  const unit = db.prepare('SELECT seq, kind, checklist, closing, created, closed_at, review FROM work_units WHERE seq = ?').get(rootSeq);
  let checklist = [];
  if (unit?.checklist) { try { checklist = JSON.parse(unit.checklist); } catch {} }
  let review = null;
  if (unit?.review) { try { review = JSON.parse(unit.review); } catch {} }

  const archNotes = db.prepare('SELECT area, title, summary, files, doc FROM arch_notes WHERE unit = ? ORDER BY id').all(rootSeq);
  const tasks = db.prepare(`
    SELECT t.id, t.title, t.status, t.files, t.done_when, t.updated, COALESCE(o.name, '미배정') AS ownerName, COALESCE(v.name, '') AS verifierName
    FROM handoff_tasks t
    LEFT JOIN members o ON o.id = t.owner
    LEFT JOIN members v ON v.id = t.verifier
    WHERE t.job_seq = ?
    ORDER BY t.id
  `).all(rootSeq);

  const events = [];
  events.push({ at: root.created, who: root.authorName, kind: 'request', title: '요청 등록 #' + root.seq, detail: String(root.body || '').slice(0, 140) });
  if (plan) {
    events.push({ at: root.created, who: '판정', kind: 'plan', title: '진행 방식 · ' + (plan.coordinate_mode || plan.state), detail: plan.judge_note || '' });
  }
  for (const m of related) {
    if (m.seq === rootSeq) continue;
    const req = String(m.request || '');
    const kind = req.startsWith('interim:') ? 'interim' : req.startsWith('coord') ? 'coord' : 'reply';
    events.push({ at: m.created, who: m.authorName, kind, title: (kind === 'interim' ? '중간 보고' : kind === 'coord' ? '조율 발언' : '답변') + ' #' + m.seq, detail: String(m.body || '').replace(/\s+/g, ' ').slice(0, 140) });
  }
  if (unit?.closed_at) {
    events.push({ at: unit.closed_at, who: '작업 단위', kind: 'close', title: '완료 보고', detail: String(unit.closing || '').slice(0, 180) });
  }

  // 4순위: 에이전트별 변경 사항과 검증 결과 집계
  const byAgent = new Map();
  const ensureAgent = (id, name, provider, model) => {
    if (!byAgent.has(id)) byAgent.set(id, { id, name, provider: provider || '', model: model || '', turns: 0, states: [], files: [], replies: 0, checklistDone: 0, checklistTotal: 0 });
    return byAgent.get(id);
  };
  for (const d of deliveries) {
    const a = ensureAgent(d.member, d.name, d.provider, d.model);
    a.turns++;
    if (!a.states.includes(d.state)) a.states.push(d.state);
  }
  for (const m of related) {
    if (!m.author.startsWith('human:') && !m.author.startsWith('system:')) {
      const a = ensureAgent(m.author, m.authorName);
      a.replies++;
    }
  }
  for (const item of checklist) {
    if (!item?.owner) continue;
    const ownerRow = db.prepare('SELECT id, name FROM members WHERE id = ?').get(item.owner);
    const a = ensureAgent(item.owner, ownerRow?.name || item.owner);
    a.checklistTotal++;
    if (item.state === 'done') a.checklistDone++;
  }
  for (const t of tasks) {
    if (!t.files) continue;
    const ownerEntry = [...byAgent.values()].find(a => a.name === t.ownerName);
    if (ownerEntry) ownerEntry.files.push(...String(t.files).split(',').map(s => s.trim()).filter(Boolean));
  }

  return {
    seq: rootSeq,
    room: root.room,
    title: String(root.body || '').replace(/\s+/g, ' ').trim().slice(0, 100),
    events,
    summary: {
      agents: byAgent.size,
      turns: deliveries.length,
      openChecklist: checklist.filter(i => i.state === 'open').length,
      closed: Boolean(unit?.closed_at),
      reviewState: review?.state || null
    },
    agents: [...byAgent.values()].map(a => ({ ...a, files: [...new Set(a.files)] })),
    checklist,
    tasks,
    archNotes
  };
}

// @arch 06#상태-응답-줄이기
function modelEfficiency(db, roomId = null) {
  // Every number comes from turn_usage, which stores the model/effort that actually ran each turn (#7838). The old
  // version joined deliveries to the agent's *current* model, so switching Sol→Astra moved Sol's history into Astra.
  const scoped = typeof roomId === 'string' && roomId.trim() ? roomId.trim() : null;
  const where = scoped ? 'WHERE room = ?' : '';
  const args = scoped ? [scoped] : [];
  const rows = db.prepare(`SELECT provider, model, COALESCE(effort,'') AS effort, phase, COUNT(*) AS turns,
      SUM(COALESCE(input,0)) AS inputTokens, SUM(COALESCE(cached,0)) AS cachedTokens, SUM(COALESCE(output,0)) AS outputTokens,
      SUM(CASE WHEN ok=1 THEN 1 ELSE 0 END) AS okTurns, SUM(CASE WHEN ok=0 THEN 1 ELSE 0 END) AS failTurns,
      SUM(CASE WHEN ok IS NOT NULL THEN 1 ELSE 0 END) AS judgedTurns,
      SUM(CASE WHEN duration_ms IS NOT NULL THEN duration_ms ELSE 0 END) AS durationSum, SUM(CASE WHEN duration_ms IS NOT NULL THEN 1 ELSE 0 END) AS durationN
    FROM turn_usage ${where} GROUP BY provider, model, COALESCE(effort,''), phase`).all(...args);
  const models = new Map();
  const keyOf = (p, m, e) => (p || 'unknown') + ':' + (m || 'default') + ':' + (e || '');
  const getEntry = (p, m, e) => {
    const k = keyOf(p, m, e);
    if (!models.has(k)) models.set(k, { provider: p || '', model: m || '기본', effort: e || '', turns: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, okTurns: 0, failTurns: 0, judgedTurns: 0, durationSum: 0, durationN: 0, revisions: 0, reviewPass: 0, reviewReject: 0, phases: {} });
    return models.get(k);
  };
  for (const r of rows) {
    const e = getEntry(r.provider, r.model, r.effort);
    for (const f of ['turns', 'inputTokens', 'cachedTokens', 'outputTokens', 'okTurns', 'failTurns', 'judgedTurns', 'durationSum', 'durationN']) e[f] += Number(r[f]) || 0;
    e.phases[r.phase || 'execution'] = (e.phases[r.phase || 'execution'] || 0) + (Number(r.turns) || 0);
    if (r.phase === 'revision') e.revisions += Number(r.turns) || 0;
  }
  // Cross review verdicts count for the model the author ran on that unit (its last execution turn there).
  const units = db.prepare(`SELECT seq, review FROM work_units WHERE review IS NOT NULL${scoped ? ' AND room = ?' : ''}`).all(...args);
  const authorModel = db.prepare(`SELECT provider, model, COALESCE(effort,'') AS effort FROM turn_usage WHERE root = ? AND member = ? AND phase IN ('execution','revision') ORDER BY id DESC LIMIT 1`);
  for (const u of units) {
    let r = null; try { r = JSON.parse(u.review); } catch {}
    if (!r?.author || !Array.isArray(r.history) || !r.history.length) continue;
    const m = authorModel.get(u.seq, r.author);
    if (!m) continue;
    const e = getEntry(m.provider, m.model, m.effort);
    for (const h of r.history) { if (h.pass) e.reviewPass++; else e.reviewReject++; }
  }
  const pct = (n, d) => d ? Math.round((n / d) * 100) : null;
  return [...models.values()].map(e => ({
    ...e,
    passRatePct: pct(e.okTurns, e.judgedTurns),
    failRatePct: pct(e.failTurns, e.judgedTurns),
    avgSeconds: e.durationN ? Math.round(e.durationSum / e.durationN / 1000) : null,
    reviewPassPct: pct(e.reviewPass, e.reviewPass + e.reviewReject),
    cacheHitPct: (e.inputTokens + e.cachedTokens) > 0 ? Math.round((e.cachedTokens / (e.inputTokens + e.cachedTokens)) * 100) : null
  })).sort((a, b) => b.turns - a.turns);
}

// @arch 06#상태-응답-줄이기
function diagnoseStuck(db, roomId, runtime) {
  const members = db.prepare(`
    SELECT m.id, m.name, m.paused, c.provider, c.model, c.last_cli_error
    FROM members m LEFT JOIN cli_sessions c ON c.member = m.id
    WHERE m.room = ? AND m.state = 'approved'
  `).all(roomId);
  const now = Date.now();
  const out = [];
  for (const m of members) {
    const busy = runtime.cliBusy.has(m.id);
    const progress = busy ? runtime.readProgress(m.id) : null;
    const pendingApp = runtime.approvals.find(a => a.member === m.id && a.state === 'pending');
    const pendingQ = db.prepare('SELECT id, question FROM agent_questions WHERE member = ? AND answered IS NULL ORDER BY rowid DESC LIMIT 1').get(m.id);
    const activeDeliv = db.prepare(`SELECT seq, state FROM deliveries WHERE member = ? AND state IN ('queued','working','submitting','accepted','uncertain') ORDER BY seq DESC LIMIT 1`).get(m.id);
    if (!busy && !pendingApp && !pendingQ && !activeDeliv && !m.last_cli_error) continue;

    let tmpResult = false;
    try {
      const files = fs.readdirSync(runtime.spoolRoot).filter(f => f.endsWith('-' + m.id + '.result.json.tmp'));
      tmpResult = files.length > 0;
    } catch {}

    let status = 'ok', summary = '정상 진행 중', recommendation = '계속 대기';
    if (pendingApp) {
      status = 'approval'; summary = '실행 승인 대기 중 (' + pendingApp.tool + ')'; recommendation = '승인 카드에서 허용 또는 거절 선택';
    } else if (pendingQ) {
      status = 'question'; summary = '사용자 답변 대기 중'; recommendation = '질문 카드에서 답변 입력';
    } else if (tmpResult) {
      status = 'spool_tmp'; summary = '결과 임시 파일(.result.tmp)이 남아 있음'; recommendation = '저장된 임시 결과 복구 대기 (자동 확인 중)';
    } else if (m.paused) {
      status = 'paused'; summary = '일시정지 상태'; recommendation = '재개(▶) 버튼으로 다시 활성화';
    } else if (m.last_cli_error) {
      let parsed = null; try { parsed = JSON.parse(m.last_cli_error); } catch {}
      status = parsed?.code === 'usage_limit' ? 'quota' : 'error';
      summary = parsed?.message || '최근 실행 오류 기록 있음';
      recommendation = status === 'quota' ? '한도 복구 대기 또는 다른 모델 배정' : '에이전트 재시도 또는 CLI 상태 확인';
    } else if (busy && progress?.at && now - progress.at > 5 * 60 * 1000) {
      status = 'stalled'; summary = '5분 이상 진행 갱신 없음 (' + (progress.step || '단계 미상') + ')'; recommendation = 'CLI 상태 점검 또는 작업 재시도 고려';
    } else if (!busy && activeDeliv) {
      status = 'queued'; summary = '대기 중 (' + activeDeliv.state + ' #' + activeDeliv.seq + ')'; recommendation = '이전 턴 또는 큐 순서 대기';
    }
    out.push({ id: m.id, name: m.name, provider: m.provider || '', model: m.model || '', status, summary, recommendation });
  }
  return out;
}

module.exports = { requestTimeline, modelEfficiency, diagnoseStuck };

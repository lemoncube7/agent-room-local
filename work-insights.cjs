'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { agentQuotaSummary, parseQuotaResetAt } = require('./limits.cjs');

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
function quotaResetFor(provider, model, limits) {
  const raw = limits?.[provider]?.windows;
  if (!raw || typeof raw !== 'object') return null;
  const entries = provider === 'agy'
    ? ((!model || /gemini/i.test(model))
      ? [raw['gemini-5h'], raw['gemini-weekly']]
      : [raw['3p-5h'], raw['3p-weekly']])
    : Object.values(raw);
  const now = Date.now();
  let earliest = null;
  for (const w of entries) {
    if (!w || typeof w !== 'object') continue;
    const ms = parseQuotaResetAt(w.resets_at ?? w.resetsAt);
    if (Number.isFinite(ms) && ms > now && (earliest === null || ms < earliest)) earliest = ms;
  }
  return earliest ? new Date(earliest).toISOString() : null;
}

const TASK_TYPES = ['coding', 'review', 'research', 'light'];
function classifyTaskType(body, phase) {
  if (phase === 'review') return 'review';
  const text = String(body || '').trim();
  if (phase === 'judge' || phase === 'summary') return 'light';
  if (/교차\s*검토|리뷰|검증/i.test(text) && !/(구현|수정|고쳐|추가|작성|배포)/i.test(text)) return 'review';
  if (/조사|분석|원인|확인|조회|측정|찾아/i.test(text) && !/(구현|수정|고쳐|추가|작성|배포)/i.test(text)) return 'research';
  if (text.length > 0 && text.length <= 140 && /[?？]|^(?:안녕|상태|뭐|어때|어떻게|요약|번역)/i.test(text) && !/(구현|수정|고쳐|추가|작성|배포)/i.test(text)) return 'light';
  return 'coding';
}

function recommendModels(models) {
  const arr = Array.isArray(models) ? models : [];
  const eligible = arr.filter(m => m.turns >= 5 && (m.quotaPct == null || m.quotaPct > 0));
  const pick = (pool, scoreFn, reasonFn) => {
    const sorted = [...pool].sort((a, b) => scoreFn(b) - scoreFn(a));
    const best = sorted[0];
    return best ? {
      provider: best.provider,
      model: best.model,
      effort: best.effort || '',
      turns: best.turns,
      passRatePct: best.passRatePct,
      interventionRatePct: best.interventionRatePct,
      quotaPct: best.quotaPct,
      reason: reasonFn(best)
    } : null;
  };
  const byTaskType = {};
  for (const type of TASK_TYPES) {
    const pool = arr
      .map(m => ({ m, t: m.byTaskType?.[type] }))
      .filter(({ m, t }) => t && t.turns >= 5 && (m.quotaPct == null || m.quotaPct > 0));
    if (!pool.length) {
      const maxTurns = arr.reduce((mx, m) => Math.max(mx, m.byTaskType?.[type]?.turns || 0), 0);
      byTaskType[type] = {
        status: 'insufficient_sample',
        message: maxTurns ? `표본 부족 (${maxTurns}/5턴) · 사용자 선택 유지` : '표본 부족 · 사용자 선택 유지',
        model: null,
        turns: maxTurns
      };
      continue;
    }
    pool.sort((a, b) => {
      const lightPen = x => (type === 'light' ? Math.min(x.t.avgSeconds ?? 30, 120) * 0.15 : 0);
      const sa = (a.t.passRatePct ?? 50) - (a.t.reworkRatePct ?? 0) * 0.5 - Math.min(a.m.interventionRatePct ?? 0, 100) * 0.35 + (a.m.quotaPct ?? 50) * 0.15 - lightPen(a);
      const sb = (b.t.passRatePct ?? 50) - (b.t.reworkRatePct ?? 0) * 0.5 - Math.min(b.m.interventionRatePct ?? 0, 100) * 0.35 + (b.m.quotaPct ?? 50) * 0.15 - lightPen(b);
      return sb - sa;
    });
    const { m, t } = pool[0];
    byTaskType[type] = {
      status: 'ready',
      provider: m.provider,
      model: m.model,
      effort: m.effort || '',
      turns: t.turns,
      passRatePct: t.passRatePct,
      reworkRatePct: t.reworkRatePct,
      interventionRatePct: m.interventionRatePct,
      quotaPct: m.quotaPct,
      reason: `${t.turns}턴 · 성공 ${t.passRatePct ?? '-'}% · 재작업 ${t.reworkRatePct ?? 0}% · 한도 ${m.quotaPct ?? '-'}%`
    };
  }
  if (!eligible.length) {
    return {
      status: 'insufficient_sample',
      userSelectionPriority: true,
      message: '표본 부족 · 사용자 선택 유지 (모델별 5턴 이상 누적 시 참고 추천을 표시합니다 · 사용자 지명 우선)',
      coding: null,
      review: null,
      light: null,
      byTaskType
    };
  }
  const coding = pick(
    eligible,
    m => (m.passRatePct ?? 50) * 1.0 + (m.reviewPassPct ?? 70) * 0.5 - Math.min(m.interventionRatePct ?? 0, 100) * 0.5 + (m.quotaPct ?? 50) * 0.15,
    m => `성공률 ${m.passRatePct ?? '-'}% · 100턴당 개입 ${m.interventionRatePct ?? 0} · 한도 ${m.quotaPct ?? '-'}%`
  );
  const review = pick(
    eligible,
    m => (m.reviewPassPct ?? m.passRatePct ?? 50) * 1.1 - (m.failRatePct ?? 0) * 0.8 + (m.quotaPct ?? 50) * 0.2,
    m => `검토 통과 ${m.reviewPassPct ?? m.passRatePct ?? '-'}% · 한도 ${m.quotaPct ?? '-'}%`
  );
  const light = pick(
    eligible,
    m => (m.passRatePct ?? 50) * 0.6 + (m.cacheHitPct ?? 0) * 0.25 + (m.quotaPct ?? 50) * 0.2 - Math.min(m.avgSeconds ?? 30, 120) * 0.3,
    m => `평균 ${m.avgSeconds ?? '-'}초 · 캐시 ${m.cacheHitPct ?? '-'}% · 한도 ${m.quotaPct ?? '-'}%`
  );
  return {
    status: 'ready',
    userSelectionPriority: true,
    message: '참고용 추천 · 사용자 지명·설정 최우선 (자동 변경 없음)',
    coding,
    review,
    light,
    byTaskType
  };
}

function modelEfficiency(db, roomId = null, options = {}) {
  // Every number comes from turn_usage, which stores the model/effort that actually ran each turn (#7838). The old
  // version joined deliveries to the agent's *current* model, so switching Sol→Astra moved Sol's history into Astra.
  const scoped = typeof roomId === 'string' && roomId.trim() ? roomId.trim() : null;
  const where = scoped ? 'WHERE room = ?' : '';
  const args = scoped ? [scoped] : [];
  const limits = options?.limits || null;
  const cols = new Set(db.prepare('PRAGMA table_info(turn_usage)').all().map(c => c.name));
  const extraSelect = [
    cols.has('cache_creation') ? 'SUM(COALESCE(cache_creation,0)) AS cacheCreationTokens' : '0 AS cacheCreationTokens',
    cols.has('uncached_input') ? 'SUM(COALESCE(uncached_input,0)) AS uncachedInputTokens' : '0 AS uncachedInputTokens',
    'SUM(CASE WHEN input IS NOT NULL THEN 1 ELSE 0 END) AS measuredTurns',
    cols.has('usage_source')
      ? "SUM(CASE WHEN COALESCE(usage_source,CASE WHEN input IS NOT NULL THEN 'measured' ELSE 'uncollected' END)='uncollected' THEN 1 ELSE 0 END) AS uncollectedTurns"
      : 'SUM(CASE WHEN input IS NULL THEN 1 ELSE 0 END) AS uncollectedTurns',
    cols.has('usage_source') ? "SUM(CASE WHEN usage_source='estimated' THEN 1 ELSE 0 END) AS estimatedTurns" : '0 AS estimatedTurns'
  ].join(', ');
  const rows = db.prepare(`SELECT provider, model, COALESCE(effort,'') AS effort, phase, COUNT(*) AS turns,
      SUM(COALESCE(input,0)) AS inputTokens, SUM(COALESCE(cached,0)) AS cachedTokens, SUM(COALESCE(output,0)) AS outputTokens,
      ${extraSelect},
      SUM(CASE WHEN ok=1 THEN 1 ELSE 0 END) AS okTurns, SUM(CASE WHEN ok=0 THEN 1 ELSE 0 END) AS failTurns,
      SUM(CASE WHEN ok IS NOT NULL THEN 1 ELSE 0 END) AS judgedTurns,
      SUM(CASE WHEN duration_ms IS NOT NULL THEN duration_ms ELSE 0 END) AS durationSum, SUM(CASE WHEN duration_ms IS NOT NULL THEN 1 ELSE 0 END) AS durationN
    FROM turn_usage ${where} GROUP BY provider, model, COALESCE(effort,''), phase`).all(...args);
  const models = new Map();
  const keyOf = (p, m, e) => (p || 'unknown') + ':' + (m || 'default') + ':' + (e || '');
  const getEntry = (p, m, e) => {
    const k = keyOf(p, m, e);
    if (!models.has(k)) models.set(k, { provider: p || '', model: m || '기본', effort: e || '', turns: 0, inputTokens: 0, cachedTokens: 0, cacheCreationTokens: 0, uncachedInputTokens: 0, outputTokens: 0, measuredTurns: 0, uncollectedTurns: 0, estimatedTurns: 0, okTurns: 0, failTurns: 0, judgedTurns: 0, durationSum: 0, durationN: 0, revisions: 0, reviewPass: 0, reviewReject: 0, userInterventions: 0, phases: {} });
    return models.get(k);
  };
  for (const r of rows) {
    const e = getEntry(r.provider, r.model, r.effort);
    for (const f of ['turns', 'inputTokens', 'cachedTokens', 'cacheCreationTokens', 'uncachedInputTokens', 'outputTokens', 'measuredTurns', 'uncollectedTurns', 'estimatedTurns', 'okTurns', 'failTurns', 'judgedTurns', 'durationSum', 'durationN']) e[f] += Number(r[f]) || 0;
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
  // 사용자 개입(모델에 1씩): errors are NOT swallowed — a wrong column name must fail loudly (#8048).
  //  1) work_units: 그 요청이 열려 있는 동안(created~closed_at, 안 닫혔으면 지금까지) 같은 방에 들어온 추가 사용자 메시지.
  //     사람 메시지는 relay_root가 NULL이라 단위의 시간 범위로 센다. 그 단위에서 마지막으로 답한 모델에 센다.
  //  2) agent_questions: 에이전트가 사용자에게 한 질문 → 그 에이전트의 직전 턴 모델.
  //  3) approval_logs: 사용자가 처리한 승인 요청(자동 허용·만료는 제외) → 그 에이전트의 직전 턴 모델.
  const roomArgs = scoped ? [scoped] : [];
  const hasTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); // 표가 없는 오래된 DB만 건너뛴다. 열 이름 오류는 그대로 던진다.
  const lastTurnOfUnit = db.prepare("SELECT provider, model, COALESCE(effort,'') AS effort FROM turn_usage WHERE root = ? AND phase IN ('execution','revision') ORDER BY id DESC LIMIT 1");
  const anyTurnOfUnit = db.prepare("SELECT provider, model, COALESCE(effort,'') AS effort FROM turn_usage WHERE root = ? ORDER BY id DESC LIMIT 1");
  const followups = !(hasTable('work_units') && hasTable('messages')) ? null : db.prepare("SELECT COUNT(*) AS n FROM messages WHERE room = ? AND seq > ? AND author LIKE 'human:%' AND retracted = 0 AND created >= ? AND (? IS NULL OR created <= ?)");
  for (const u of !(hasTable('work_units') && hasTable('messages')) ? [] : db.prepare('SELECT seq, room, created, closed_at FROM work_units' + (scoped ? ' WHERE room = ?' : '')).all(...roomArgs)) {
    const n = followups.get(u.room, u.seq, u.created, u.closed_at, u.closed_at).n;
    if (!n) continue;
    const m = lastTurnOfUnit.get(u.seq) || anyTurnOfUnit.get(u.seq);
    if (m) getEntry(m.provider, m.model, m.effort).userInterventions += n;
  }
  const beforeTurn = db.prepare("SELECT provider, model, COALESCE(effort,'') AS effort FROM turn_usage WHERE room = ? AND member = ? AND recorded_at <= ? ORDER BY id DESC LIMIT 1");
  const countFor = (sql) => {
    for (const q of db.prepare(sql + (scoped ? ' AND room = ?' : '')).all(...roomArgs)) {
      const m = beforeTurn.get(q.room, q.member, q.created);
      if (m) getEntry(m.provider, m.model, m.effort).userInterventions++;
    }
  };
  if (hasTable('agent_questions')) countFor('SELECT room, member, created FROM agent_questions WHERE 1=1');
  if (hasTable('approval_logs')) countFor("SELECT room, member, created FROM approval_logs WHERE decision IN ('allowed','allowed_always','denied')");
  const typeStats = new Map();
  const hasMsgTbl = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get());
  const hasMsgBody = hasMsgTbl && new Set(db.prepare('PRAGMA table_info(messages)').all().map(c => c.name)).has('body');
  const rawTurns = db.prepare(hasMsgBody
    ? `SELECT t.provider, t.model, COALESCE(t.effort,'') AS effort, t.phase, t.ok, t.duration_ms, ${cols.has('uncached_input') ? 't.uncached_input' : 't.input'} AS uncached_input, m.body FROM turn_usage t LEFT JOIN messages m ON m.seq = COALESCE(t.root, t.message)${scoped ? ' WHERE t.room = ?' : ''}`
    : `SELECT provider, model, COALESCE(effort,'') AS effort, phase, ok, duration_ms, ${cols.has('uncached_input') ? 'uncached_input' : 'input'} AS uncached_input, '' AS body FROM turn_usage${scoped ? ' WHERE room = ?' : ''}`).all(...args);
  for (const r of rawTurns) {
    const k = keyOf(r.provider, r.model, r.effort);
    if (!typeStats.has(k)) typeStats.set(k, {});
    const bucket = typeStats.get(k);
    const tt = classifyTaskType(r.body, r.phase);
    const s = bucket[tt] || (bucket[tt] = { turns: 0, okTurns: 0, judgedTurns: 0, revisions: 0, durationSum: 0, durationN: 0, uncachedSum: 0, uncachedN: 0 });
    s.turns++;
    if (r.ok === 1) { s.okTurns++; s.judgedTurns++; } else if (r.ok === 0) s.judgedTurns++;
    if (r.phase === 'revision') s.revisions++;
    if (r.duration_ms != null) { s.durationSum += Number(r.duration_ms) || 0; s.durationN++; }
    if (r.uncached_input != null) { s.uncachedSum += Number(r.uncached_input) || 0; s.uncachedN++; }
  }
  const pct = (n, d) => d ? Math.round((n / d) * 100) : null;
  const list = [...models.values()].map(e => {
    const q = limits && e.provider ? agentQuotaSummary(e.provider, e.model, limits) : null;
    const rawTypes = typeStats.get(keyOf(e.provider, e.model, e.effort)) || {};
    const byTaskType = {};
    const invRate = pct(e.userInterventions, e.turns);
    for (const tt of TASK_TYPES) {
      const s = rawTypes[tt];
      if (!s) continue;
      byTaskType[tt] = {
        turns: s.turns,
        passRatePct: pct(s.okTurns, s.judgedTurns),
        reworkRatePct: pct(s.revisions, s.turns),
        interventionRatePct: invRate,
        avgSeconds: s.durationN ? Math.round(s.durationSum / s.durationN / 1000) : null,
        avgUncachedInput: s.uncachedN ? Math.round(s.uncachedSum / s.uncachedN) : null,
        sampleSufficient: s.turns >= 5
      };
    }
    return {
      ...e,
      passRatePct: pct(e.okTurns, e.judgedTurns),
      failRatePct: pct(e.failTurns, e.judgedTurns),
      avgSeconds: e.durationN ? Math.round(e.durationSum / e.durationN / 1000) : null,
      reviewPassPct: pct(e.reviewPass, e.reviewPass + e.reviewReject),
      cacheHitPct: (e.inputTokens + e.cachedTokens) > 0 ? Math.round((e.cachedTokens / (e.inputTokens + e.cachedTokens)) * 100) : null,
      // 100턴당 개입 횟수: 승인은 한 턴에 여러 번 나올 수 있어 100을 넘을 수 있다(비율이 아님). 추천 점수에서는 100으로 자른다.
      interventionRatePct: invRate,
      quotaPct: q ? q.minRemainingPct : null,
      quotaConfidence: q ? q.confidence : null,
      quotaResetAt: limits && e.provider ? quotaResetFor(e.provider, e.model, limits) : null,
      byTaskType
    };
  }).sort((a, b) => b.turns - a.turns);
  return list;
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

// 도구별 추정 소모량(tool_stats 집계 결과)에서 대형 파일 반복 조회와 명령 출력 과다 패턴을 진단한다.
// 모든 수치는 tool_stats 글자 수 기반 추정치(source: 'estimated')임을 명시한다.
// @arch 03#맥락-자르기
function toolUsageDiagnostics(tools = []) {
  const arr = Array.isArray(tools) ? tools : [];
  const READ_RE = /(?:^|[:/])(read|read_file|view_file|read_room|read_messages|cat|get-content)$/i;
  const CMD_RE = /(?:^|[:/])(bash|run_command|command_execution|grep|grep_search|find_by_name|powershell)$/i;
  const repeatedReadHotspots = [];
  const verboseOutputHotspots = [];
  let totalEstTokens = 0;
  for (const t of arr) {
    if (!t || typeof t !== 'object') continue;
    const calls = Number(t.calls) || 0;
    const outputChars = Number(t.outputChars) || 0;
    const estTokens = Number(t.estTokens) || 0;
    totalEstTokens += estTokens;
    const name = String(t.tool || '');
    const avgOutputChars = calls ? Math.round(outputChars / calls) : 0;
    if (READ_RE.test(name) && (calls >= 6 || estTokens >= 4000)) {
      repeatedReadHotspots.push({
        tool: name,
        calls,
        estTokens,
        source: 'estimated',
        hint: `${name} 반복 조회 (${calls}회 · 약 ${estTokens}토큰 추정) — 줄 범위 지정·검색 우선, 필요 시 원문 재조회`
      });
    }
    if (CMD_RE.test(name) && (outputChars >= 16000 || avgOutputChars >= 4000)) {
      verboseOutputHotspots.push({
        tool: name,
        calls,
        outputChars,
        avgOutputChars,
        estTokens,
        source: 'estimated',
        hint: `${name} 출력 과다 (평균 ${avgOutputChars}자 · 총 ${outputChars}자 추정) — 요약·tail 우선, 필요 시 로그 원문 확인`
      });
    }
  }
  return {
    source: 'estimated',
    totalEstTokens,
    repeatedReadHotspots,
    verboseOutputHotspots,
    hasHotspots: repeatedReadHotspots.length > 0 || verboseOutputHotspots.length > 0
  };
}

module.exports = { requestTimeline, modelEfficiency, recommendModels, diagnoseStuck, toolUsageDiagnostics };

'use strict';
// 전체 현황 (요청별 한 줄 현황판). 허브 DB(work_units·messages·deliveries·handoff_tasks·agent_questions)만 읽는다.
// 의존: project-ledger.cjs의 git 색인(요청 번호가 적힌 커밋 → 들어간 버전) 하나뿐이고, repoRoot가 없으면 커밋 열만 비운다.
// @arch 06#전체-현황
const ledger = require('./project-ledger.cjs');

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_RUN = ['working', 'submitting', 'accepted'];
const ACTIVE_WAIT = ['queued', 'ranking', 'coordination_wait', 'coordination_speaking', 'uncertain'];
const STATUS_LABEL = { done: '끝남', running: '진행 중', waiting: '대기', stalled: '멈춤', reviewing: '검토 중', no_verdict: '판정 없음', rejected: '반려' };
const FILTERS = new Set(['all', 'running', 'needsUser', 'unverified', 'done']);

const tableOk = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const parseJson = (raw, fallback) => { try { const v = JSON.parse(raw); return v ?? fallback; } catch { return fallback; } };
const firstLine = text => String(text || '').split(/\r?\n/).map(s => s.trim()).find(Boolean)?.slice(0, 120) || '';
const ms = iso => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? t : 0; };

function classify(unit, review, active, now) {
  if (review?.state === 'rejected' && !unit.closed_at) return 'rejected';
  if (review?.state === 'rejected_final') return 'rejected';
  if (review?.state === 'no_verdict') return 'no_verdict';
  if (review?.state === 'pending' && !unit.closed_at) return 'reviewing';
  if (unit.closed_at) return 'done';
  if (active.run) return 'running';
  if (active.wait) return 'waiting';
  return 'stalled';
}

function buildStatusBoard({ db, room, installedVersion = null, repoRoot = null, approvals = [], backgroundJobs = [], now = Date.now(), idleMs = DAY_MS, limit = 60, filter = 'all' } = {}) {
  if (!db || !room) throw new Error('db and room are required.');
  const effectiveFilter = FILTERS.has(filter) ? filter : 'all';
  const cap = Math.max(1, Math.min(200, limit | 0 || 60));
  const units = db.prepare('SELECT * FROM work_units WHERE room=? ORDER BY seq DESC LIMIT ?').all(room, cap);
  // 최근 목록 밖에 오래 남은 열린 작업도 정리 대상이라 따로 더 싣는다(최대 100개).
  const oldest = units.length ? units[units.length - 1].seq : 0;
  if (units.length >= cap) units.push(...db.prepare('SELECT * FROM work_units WHERE room=? AND closed_at IS NULL AND seq<? ORDER BY seq DESC LIMIT 100').all(room, oldest));
  let gitIndex = null;
  try { if (repoRoot) gitIndex = ledger.loadGitIndex(repoRoot); } catch { gitIndex = null; }
  const hasTasks = tableOk(db, 'handoff_tasks');
  const rows = [];
  for (const unit of units) {
    const msg = db.prepare('SELECT body,created,retracted FROM messages WHERE seq=?').get(unit.seq);
    if (!msg || msg.retracted) continue;
    const deliveryStates = db.prepare('SELECT d.state,d.member FROM deliveries d JOIN messages m ON m.seq=d.seq WHERE (m.seq=? OR m.relay_root=?)').all(unit.seq, unit.seq);
    const taskRows = hasTasks ? db.prepare("SELECT owner,status FROM handoff_tasks WHERE job_seq=? AND status NOT IN ('done','cancelled','declined')").all(unit.seq) : [];
    const active = {
      run: deliveryStates.some(d => ACTIVE_RUN.includes(d.state)) || taskRows.some(t => t.status === 'working'),
      wait: deliveryStates.some(d => ACTIVE_WAIT.includes(d.state)) || taskRows.length > 0
    };
    const lastRow = db.prepare('SELECT MAX(created) AS at FROM messages WHERE seq=? OR relay_root=?').get(unit.seq, unit.seq);
    const lastActivity = Math.max(ms(lastRow?.at), ms(msg.created), ms(unit.closed_at));
    const review = parseJson(unit.review, null);
    const items = parseJson(unit.checklist, []);
    const list = Array.isArray(items) ? items : [];
    const done = list.filter(i => i.state === 'done').length;
    const unverified = list.filter(i => i.state === 'unverified').length;
    const dropped = list.filter(i => i.state === 'dropped').length;
    // 백그라운드 작업(배포·긴 시험)을 기다리는 중이면 멈춤이 아니라 진행 중이다.
    const bg = backgroundJobs.find(j => j.alive && j.room === room && (j.root == null || j.root === unit.seq)) || null;
    let status = classify(unit, review, active, now);
    if (bg && status === 'stalled') status = 'running';
    const owners = new Set();
    for (const t of taskRows) if (t.owner) owners.add(t.owner);
    if (!owners.size) {
      const author = db.prepare("SELECT m.name FROM messages x JOIN members m ON m.id=x.author WHERE x.relay_root=? AND x.retracted=0 ORDER BY x.seq DESC LIMIT 1").get(unit.seq);
      if (author?.name) owners.add(author.name);
    }
    const ownerNames = [...owners].map(id => db.prepare('SELECT name FROM members WHERE id=?').get(id)?.name || id);
    const commits = (gitIndex?.commitsBySeq?.get(unit.seq) || []).map(c => ({ sha: c.short, subject: c.subject.slice(0, 80), version: c.firstVersion || null }));
    const versions = [...new Set(commits.map(c => c.version).filter(Boolean))];
    const reviewNeedsUser = review?.state === 'rejected_final' || review?.state === 'no_verdict';
    const idle = now - lastActivity;
    const stale = !unit.closed_at && idle >= idleMs;
    rows.push({
      seq: unit.seq,
      title: firstLine(msg.body),
      kind: unit.kind,
      status,
      statusLabel: STATUS_LABEL[status],
      background: bg ? { label: bg.label, idleMinutes: Math.max(0, Math.round((now - bg.lastActivity) / 60000)) } : null,
      owner: ownerNames.join(', ') || null,
      checklist: { done, total: list.length, unverified, dropped },
      needsUser: unverified > 0 || reviewNeedsUser,
      needsUserReasons: [unverified > 0 ? `미확인 ${unverified}건` : null, review?.state === 'rejected_final' ? '교차 검토 반려' : null, review?.state === 'no_verdict' ? '교차 검토 판정 없음' : null].filter(Boolean),
      commits: commits.slice(0, 5),
      versions,
      installed: Boolean(installedVersion && versions.length && versions.every(v => (ledger.compareSemver(v, installedVersion) ?? 1) <= 0)),
      lastActivity: lastActivity ? new Date(lastActivity).toISOString() : null,
      idleHours: lastActivity ? Math.floor(idle / 3600000) : null,
      stale,
      closingReport: unit.closing ? String(unit.closing).slice(0, 300) : null
    });
  }
  const openQuestions = tableOk(db, 'agent_questions') ? db.prepare('SELECT COUNT(*) AS n FROM agent_questions WHERE room=? AND answered IS NULL').get(room).n : 0;
  const pendingApprovals = approvals.filter(a => a.room === room && (a.state || 'pending') === 'pending').length;
  const totals = {
    running: rows.filter(r => r.status === 'running' || r.status === 'waiting' || r.status === 'reviewing').length,
    needsUser: rows.filter(r => r.needsUser).length + openQuestions + pendingApprovals,
    unverified: rows.reduce((n, r) => n + r.checklist.unverified, 0),
    stale: rows.filter(r => r.stale).length,
    openQuestions,
    pendingApprovals,
    installedVersion: installedVersion || null,
    units: rows.length
  };
  const pick = {
    all: () => true,
    running: r => ['running', 'waiting', 'reviewing', 'stalled'].includes(r.status),
    needsUser: r => r.needsUser,
    unverified: r => r.checklist.unverified > 0,
    done: r => r.status === 'done'
  }[effectiveFilter];
  return { ok: true, room, filter: effectiveFilter, totals, rows: rows.filter(pick), idleHours: Math.round(idleMs / 3600000) };
}

// 사용자가 고른 오래된 열린 작업만 닫는다. 닫는 쪽(허브)이 closeUnit/writeReview를 넘겨 준다.
// choice: 'close'(정리) | 'pass'(판정 없음을 통과로) | 'keep'(그대로 둠)
function cleanupUnits({ db, room, picks, closeUnit, writeReview, now = Date.now() }) {
  const stamp = new Date(now).toISOString();
  const closed = [], kept = [], skipped = [], warned = [];
  for (const pick of Array.isArray(picks) ? picks : []) {
    const seq = Number(pick?.seq), choice = String(pick?.choice || 'keep');
    const unit = Number.isInteger(seq) ? db.prepare('SELECT * FROM work_units WHERE seq=? AND room=?').get(seq, room) : null;
    if (!unit) { skipped.push({ seq, reason: '이 방의 작업이 아니에요' }); continue; }
    if (choice === 'keep') { kept.push(seq); continue; }
    const review = parseJson(unit.review, null);
    const items = parseJson(unit.checklist, []);
    const unverified = (Array.isArray(items) ? items : []).filter(i => i.state === 'unverified').length;
    if (choice === 'pass') {
      if (review?.state !== 'no_verdict') { skipped.push({ seq, reason: '판정 없음 상태가 아니에요' }); continue; }
      writeReview(seq, { ...review, state: 'passed', userSettled: stamp });
      closed.push(seq);
      if (unverified) warned.push(seq);
      continue;
    }
    if (choice !== 'close') { skipped.push({ seq, reason: '알 수 없는 선택' }); continue; }
    if (unit.closed_at) { skipped.push({ seq, reason: '이미 닫혔어요' }); continue; }
    const base = unit.closing ? String(unit.closing).trim() + '\n\n' : '';
    closeUnit(seq, base + `사용자가 정리함 · ${stamp} · 근거: 오래 움직임이 없는 열린 작업을 사용자가 직접 골라 닫음` + (unverified ? ` · 미확인 ${unverified}건이 남은 채로 닫음` : ''));
    closed.push(seq);
    if (unverified) warned.push(seq);
  }
  return { ok: true, closed, kept, skipped, warned, at: stamp };
}

// 휴대폰 스냅샷용 축소본: 줄 수와 글자 수를 줄이고, 닫는 데 필요한 것(stale·미확인)만 남긴다.
function compactBoard(board, { maxRows = 30 } = {}) {
  return {
    room: board.room,
    totals: board.totals,
    idleHours: board.idleHours,
    rows: board.rows.slice(0, maxRows).map(r => ({
      seq: r.seq, title: r.title.slice(0, 60), status: r.status, statusLabel: r.statusLabel, owner: r.owner,
      done: r.checklist.done, total: r.checklist.total, unverified: r.checklist.unverified,
      needsUser: r.needsUser, versions: r.versions, stale: r.stale, idleHours: r.idleHours,
      noVerdict: r.status === 'no_verdict',
      background: r.background
    }))
  };
}

module.exports = { buildStatusBoard, cleanupUnits, compactBoard, STATUS_LABEL, FILTERS };

'use strict';
// @arch 03#임시-활성화-사용자-잠금
const WAKE_CHAIN_MAX = 3;
const WAKE_MODES = new Set(['once', 'task', 'persistent']);

function parseWakeTagSpec(rawSpec) {
  const raw = String(rawSpec || '').trim();
  if (!raw) return null;
  const parts = (raw.includes('|') ? raw.split('|') : raw.split('/')).map(s => s.trim());
  const target = parts[0] || '';
  if (!target) return null;
  const third = String(parts[2] || '').toLowerCase();
  const secondLower = String(parts[1] || '').toLowerCase();
  let mode = 'once';
  let reason = parts[1] || '';
  if (WAKE_MODES.has(third)) {
    mode = third;
  } else if (parts.length === 2 && WAKE_MODES.has(secondLower)) {
    mode = secondLower;
    reason = '';
  }
  return { target, reason: reason.slice(0, 300), mode };
}

function parseTempWake(json) {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function createWakeManager({
  db,
  one,
  all,
  run,
  quotaExhausted = () => false,
  cliBusy = new Set(),
  notify = () => {},
  readAppSettings = () => ({})
}) {
  function wakeAgent({ room, targetRef, callerId = null, reason = '', mode = 'once', unitSeq = null, system = false } = {}) {
    const normMode = WAKE_MODES.has(String(mode || 'once').toLowerCase()) ? String(mode || 'once').toLowerCase() : 'once';
    if (normMode === 'task' && (!Number.isSafeInteger(unitSeq) || !one('SELECT seq FROM work_units WHERE seq=? AND room=? AND closed_at IS NULL', unitSeq, room))) {
      return { ok: false, error: '같은 방의 열린 작업이 있어야 task 모드로 깨울 수 있어요.' };
    }
    if (normMode === 'persistent' && !readAppSettings()?.allowPersistentAgentWake) {
      return { ok: false, error: '계속 활성화(persistent)는 앱 설정에서 허용해야 사용할 수 있어요.' };
    }
    const ref = String(targetRef || '').trim();
    if (!ref) return { ok: false, error: '활성화할 에이전트 이름을 입력해 주세요.' };
    const target = one(
      "SELECT m.id,m.name,m.room,m.state,m.paused,m.user_locked,m.temp_wake_json FROM members m JOIN cli_sessions c ON c.member=m.id WHERE m.room=? AND (m.id=? OR lower(m.name)=lower(?))",
      room, ref, ref
    );
    if (!target || target.state !== 'approved') {
      return { ok: false, error: '같은 방의 승인된 에이전트만 활성화할 수 있어요.' };
    }
    if (callerId && target.id === callerId) {
      return { ok: false, error: '자기 자신은 활성화할 수 없어요.' };
    }
    if (Number(target.user_locked) === 1) {
      return { ok: false, error: `${target.name}은(는) 사용자가 잠금 상태라 활성화할 수 없어요.` };
    }
    if (quotaExhausted(target.id)) {
      return { ok: false, error: `${target.name}은(는) 현재 사용량 한도가 소진되어 활성화할 수 없어요.` };
    }
    const existing = parseTempWake(target.temp_wake_json);
    if (!target.paused) {
      if (existing) {
        return { ok: true, alreadyWoken: true, target, wake: existing };
      }
      return { ok: true, alreadyActive: true, target };
    }

    let chainDepth = 1;
    let callerName = system ? '시스템' : '에이전트';
    if (callerId) {
      const caller = one('SELECT name, temp_wake_json FROM members WHERE id=?', callerId);
      if (caller?.name) callerName = caller.name;
      const callerWake = parseTempWake(caller?.temp_wake_json);
      if (callerWake) chainDepth = (Number(callerWake.chainDepth) || 1) + 1;
      if (chainDepth > WAKE_CHAIN_MAX) {
        return { ok: false, error: `연쇄 활성화 상한(${WAKE_CHAIN_MAX}단계)에 도달해 더 이상 깨울 수 없어요.` };
      }
    }

    const wakeInfo = {
      mode: normMode,
      reason: String(reason || '').trim().slice(0, 300) || '임시 작업 지원',
      by: callerId || 'system',
      byName: callerName,
      unitSeq: unitSeq || null,
      chainDepth,
      at: new Date().toISOString()
    };

    if (normMode === 'persistent') {
      run('UPDATE members SET paused=0, temp_wake_json=NULL WHERE id=?', target.id);
    } else {
      run('UPDATE members SET paused=0, temp_wake_json=? WHERE id=?', JSON.stringify(wakeInfo), target.id);
    }
    notify();
    return { ok: true, woken: true, target: { ...target, paused: 0 }, wake: wakeInfo };
  }

  function completeWakeAfterTurn(memberId) {
    const row = one('SELECT id, room, name, paused, user_locked, temp_wake_json FROM members WHERE id=?', memberId);
    const wake = parseTempWake(row?.temp_wake_json);
    if (!wake) return { repaused: false };
    if (wake.mode !== 'once') return { repaused: false, mode: wake.mode };
    if (cliBusy.has(memberId)) return { repaused: false, mode: 'once', busy: true };
    const pending = one("SELECT 1 FROM deliveries WHERE member=? AND state IN ('queued','submitting','working','accepted') AND COALESCE(priority,1)>0", memberId);
    if (pending) return { repaused: false, mode: 'once', pending: true };
    run('UPDATE members SET paused=1, temp_wake_json=NULL WHERE id=?', memberId);
    notify();
    return { repaused: true, mode: 'once', name: row.name };
  }

  function completeWakeForUnit(unitSeq) {
    if (!unitSeq) return 0;
    const rows = all('SELECT id, room, temp_wake_json FROM members WHERE temp_wake_json IS NOT NULL');
    let count = 0;
    for (const r of rows) {
      const wake = parseTempWake(r.temp_wake_json);
      if (wake?.mode === 'task' && Number(wake.unitSeq) === Number(unitSeq) && one('SELECT seq FROM work_units WHERE seq=? AND room=?', unitSeq, r.room)) {
        run('UPDATE members SET paused=1, temp_wake_json=NULL WHERE id=?', r.id);
        count++;
      }
    }
    if (count) notify();
    return count;
  }

  // 깨웠는데 한 번도 턴을 받지 못한 once 에이전트가 계속 활성으로 남지 않게, 오래 놀고 있으면 다시 일시정지한다.
  function expireIdleWakes(maxAgeMs = 10 * 60 * 1000, now = Date.now()) {
    let count = 0;
    for (const r of all('SELECT id, temp_wake_json FROM members WHERE temp_wake_json IS NOT NULL')) {
      const wake = parseTempWake(r.temp_wake_json);
      if (wake?.mode !== 'once' || cliBusy.has(r.id)) continue;
      if (now - Date.parse(wake.at || 0) < maxAgeMs) continue;
      if (one("SELECT 1 FROM deliveries WHERE member=? AND state IN ('queued','submitting','working','accepted') AND COALESCE(priority,1)>0", r.id)) continue;
      run('UPDATE members SET paused=1, temp_wake_json=NULL WHERE id=?', r.id);
      count++;
    }
    if (count) notify();
    return count;
  }

  function clearWakeOnUserAction(memberId) {
    run('UPDATE members SET temp_wake_json=NULL WHERE id=?', memberId);
  }

  function reconcileWakesOnStartup() {
    const rows = all('SELECT id, room, paused, user_locked, temp_wake_json FROM members WHERE temp_wake_json IS NOT NULL');
    let changed = 0;
    for (const r of rows) {
      const wake = parseTempWake(r.temp_wake_json);
      if (!wake || r.paused || r.user_locked) {
        run('UPDATE members SET temp_wake_json=NULL WHERE id=?', r.id);
        changed++;
        continue;
      }
      if (wake.mode === 'once') {
        const pending = one("SELECT 1 FROM deliveries WHERE member=? AND state IN ('queued','submitting','working','accepted') AND COALESCE(priority,1)>0", r.id);
        if (!pending) {
          run('UPDATE members SET paused=1, temp_wake_json=NULL WHERE id=?', r.id);
          changed++;
        }
      } else if (wake.mode === 'task') {
        const unit = wake.unitSeq && one('SELECT closed_at FROM work_units WHERE seq=? AND room=?', wake.unitSeq, r.room);
        if (!unit || unit.closed_at) {
          run('UPDATE members SET paused=1, temp_wake_json=NULL WHERE id=?', r.id);
          changed++;
        }
      }
    }
    if (changed) notify();
    return changed;
  }

  return {
    wakeAgent,
    completeWakeAfterTurn,
    completeWakeForUnit,
    expireIdleWakes,
    clearWakeOnUserAction,
    reconcileWakesOnStartup
  };
}

module.exports = {
  WAKE_CHAIN_MAX,
  parseWakeTagSpec,
  parseTempWake,
  createWakeManager
};

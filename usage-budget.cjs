'use strict';
// @arch 03#한도-예산-배정
const { parseQuotaResetAt } = require('./limits.cjs');

const FIVE_HOURS_MS = 5 * 3600 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;

const VALID_STRATEGIES = ['performance', 'balanced', 'save', 'custom'];
const VALID_PREFS = ['active', 'balanced', 'save', 'manual'];

function normalizeBudgetSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const strategy = VALID_STRATEGIES.includes(src.strategy) ? src.strategy : 'balanced';
  const rawPrefs = src.familyPrefs && typeof src.familyPrefs === 'object' ? src.familyPrefs : {};
  const familyPrefs = {};
  for (const k of ['claude', 'agy', 'codex']) {
    familyPrefs[k] = VALID_PREFS.includes(rawPrefs[k]) ? rawPrefs[k] : 'balanced';
  }
  return {
    strategy,
    considerResetTime: src.considerResetTime !== false,
    considerWeekly: src.considerWeekly !== false,
    considerContext: src.considerContext !== false,
    autoResumeOnReset: src.autoResumeOnReset !== false,
    familyPrefs
  };
}

function formatDurationShort(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'now';
  const mins = Math.max(1, Math.round(ms / 60000));
  if (mins < 60) return mins + 'm';
  if (mins < 1440) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h}h${m}m` : `${h}h`;
  }
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  return h ? `${d}d${h}h` : `${d}d`;
}

function selectWindows(provider, model, limits) {
  const raw = limits?.[provider]?.windows;
  if (!raw || typeof raw !== 'object') return { shortWin: null, weeklyWin: null };
  if (provider === 'agy') {
    const isGemini = !model || /gemini/i.test(model);
    return {
      shortWin: raw[isGemini ? 'gemini-5h' : '3p-5h'] || null,
      weeklyWin: raw[isGemini ? 'gemini-weekly' : '3p-weekly'] || null
    };
  }
  return {
    shortWin: raw.five_hour || raw.primary || null,
    weeklyWin: raw.seven_day || raw.secondary || null
  };
}

function inspectWindow(win, windowDurationMs, now) {
  if (!win || typeof win !== 'object') return null;
  const resetAt = parseQuotaResetAt(win.resets_at ?? win.resetsAt);
  const hasReset = Number.isFinite(resetAt);
  const expired = hasReset && resetAt <= now;
  const hasUtil = win.utilization !== null && win.utilization !== undefined && Number.isFinite(Number(win.utilization));
  const usedPct = expired ? 0 : hasUtil ? Math.max(0, Math.min(100, Math.round(Number(win.utilization) * 100))) : null;
  const remPct = usedPct === null ? null : Math.max(0, 100 - usedPct);
  const msLeft = hasReset ? Math.max(0, resetAt - now) : null;
  const elapsedFrac = msLeft !== null && windowDurationMs > 0
    ? Math.max(0, Math.min(1, 1 - msLeft / windowDurationMs))
    : null;
  const source = !hasUtil && !expired ? 'unknown' : expired ? 'reset_estimated' : 'measured';
  return {
    usedPct,
    remPct,
    resetAt: hasReset ? resetAt : null,
    msLeft,
    resetsIn: expired ? 'reset' : msLeft !== null ? formatDurationShort(msLeft) : null,
    elapsedFrac,
    source
  };
}

function evaluatePoolBudget(provider, model, limits, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const settings = normalizeBudgetSettings(options.settings);
  const { shortWin, weeklyWin } = selectWindows(provider, model, limits);
  const short = inspectWindow(shortWin, FIVE_HOURS_MS, now);
  const weekly = inspectWindow(weeklyWin, SEVEN_DAYS_MS, now);
  const pref = settings.familyPrefs[provider] || 'balanced';

  const shortRem = short?.remPct ?? null;
  const shortUsed = short?.usedPct ?? null;
  const shortMinsLeft = short?.msLeft != null ? Math.round(short.msLeft / 60000) : null;
  const weeklyRem = weekly?.remPct ?? null;
  const weeklyHoursLeft = weekly?.msLeft != null ? Math.round((weekly.msLeft / 3600000) * 10) / 10 : null;

  // Pace ratio > 1.0 means consuming faster than wall-clock window progress.
  const shortPaceRatio = shortUsed !== null && short?.elapsedFrac != null
    ? Math.round((shortUsed / Math.max(8, short.elapsedFrac * 100)) * 100) / 100
    : null;
  const expectedWeeklyRem = weekly?.elapsedFrac != null ? Math.round((1 - weekly.elapsedFrac) * 100) : null;
  const weeklySurplusPct = weeklyRem !== null && expectedWeeklyRem !== null ? weeklyRem - expectedWeeklyRem : null;

  const burnRateNote = Number.isFinite(options.recentTurnsPerHour) && options.recentTurnsPerHour > 0
    ? { recentTurnsPerHour: Math.round(options.recentTurnsPerHour * 10) / 10, note: '최근 턴 속도(토큰과 실제 구독 한도 차감은 다름)' }
    : null;

  let advice = 'normal';
  let reason = '기본 균형 배정';

  if (shortRem === 0 || weeklyRem === 0) {
    advice = 'exhausted';
    reason = shortRem === 0 ? '단기(5시간) 한도 소진' : '주간 한도 소진';
  } else if (pref === 'manual') {
    advice = 'conserve';
    reason = '사용자 설정: 직접 지명·중요 판단 위주';
  } else if (settings.considerWeekly && weeklyRem !== null && weeklyRem <= 15 && (weeklyHoursLeft === null || weeklyHoursLeft > 12)) {
    advice = 'conserve';
    reason = `주간 한도 ${weeklyRem}% 남음(초기화까지 ${weekly.resetsIn || '?'}) — 단기 여유와 무관하게 절약`;
  } else if (settings.considerResetTime && shortUsed !== null && shortUsed >= 85 && shortMinsLeft !== null && shortMinsLeft <= 20) {
    advice = 'prefer';
    reason = `단기 초기화 임박(${shortMinsLeft}분 후) — 남은 한도 ${shortRem}% 적극 활용`;
  } else if (settings.considerResetTime && shortUsed !== null && shortUsed >= 90 && shortMinsLeft !== null && shortMinsLeft >= 60) {
    advice = 'avoid';
    reason = `단기 ${shortUsed}% 소진(초기화까지 ${short.resetsIn}) — 신규 대규모 작업 자제`;
  } else if (settings.considerResetTime && shortUsed !== null && shortUsed >= 80 && shortMinsLeft !== null && shortMinsLeft >= 120) {
    advice = 'conserve';
    reason = `단기 ${shortUsed}% 소진(초기화까지 ${short.resetsIn}) — 중요 작업 위주`;
  } else if (settings.strategy === 'save' || pref === 'save') {
    advice = shortRem !== null && shortRem < 50 ? 'conserve' : 'spread';
    reason = '절약 전략 설정 — 가벼운 작업 분산';
  } else if (settings.considerResetTime && settings.strategy !== 'performance' && shortPaceRatio !== null && shortPaceRatio >= 1.35 && shortUsed >= 35 && (shortMinsLeft === null || shortMinsLeft >= 45)) {
    advice = 'spread';
    reason = `시간 경과보다 소진 빠름(속도 ${shortPaceRatio}배) — 일반·반복 작업 분산 권장`;
  } else if (settings.strategy === 'performance' || pref === 'active') {
    advice = 'prefer';
    reason = '적극 활용 설정';
  } else if (settings.considerWeekly && weeklySurplusPct !== null && weeklySurplusPct >= 15 && (shortRem === null || shortRem >= 40)) {
    advice = 'prefer';
    reason = `주간 잔량 여유(${weeklyRem}%, 기간 대비 +${weeklySurplusPct}%p) — 적극 활용 가능`;
  }

  return {
    provider,
    model: model || null,
    advice,
    reason,
    short,
    weekly,
    shortPaceRatio,
    weeklySurplusPct,
    burnRateNote
  };
}

function formatBudgetForJudge(budget, { hasWarmContext = false } = {}) {
  if (!budget) return '';
  const parts = [];
  if (budget.short && budget.short.remPct !== null) {
    const pace = budget.shortPaceRatio !== null && budget.short.usedPct >= 20 ? `, pace ${budget.shortPaceRatio}x` : '';
    parts.push(`5h ${budget.short.remPct}%${budget.short.resetsIn ? ` (${budget.short.resetsIn}${pace})` : ''}`);
  }
  if (budget.weekly && budget.weekly.remPct !== null) {
    parts.push(`wk ${budget.weekly.remPct}%${budget.weekly.resetsIn ? ` (${budget.weekly.resetsIn})` : ''}`);
  }
  if (budget.advice && budget.advice !== 'normal') parts.push(`budget:${budget.advice}`);
  if (hasWarmContext) parts.push('ctx:warm');
  return parts.join(' · ');
}

function buildJudgeBudgetGuidance(settings) {
  const s = normalizeBudgetSettings(settings);
  const strategyLabel = {
    performance: 'performance-first (pick the strongest fit when available)',
    balanced: 'balanced pacing (align quota burn with reset times; spread routine work when a pool burns faster than time)',
    save: 'quota-saving (prefer lower-cost/abundant pools for routine tasks)',
    custom: 'custom family preferences'
  }[s.strategy];
  const lines = [
    `- Usage budget strategy: ${strategyLabel}. Use the per-agent 5h/weekly remaining %, reset time, pace ratio, budget hint (prefer/normal/spread/conserve/avoid/exhausted), and ctx:warm as soft guidance—NEVER override explicit user naming or hard rules.`,
    '- Budget hints: "prefer" = abundant weekly quota or imminent 5h reset (use actively); "spread" = burning faster than elapsed time (offload routine/repetitive tasks to abundant peers); "conserve" = keep for critical/complex work; "avoid" = near 5h limit with >1h left (avoid large new tasks); "exhausted" = 0% left.'
  ];
  if (s.considerContext) {
    lines.push('- Context continuity: when an agent has ctx:warm on the same ongoing topic and is not exhausted/avoid, prefer keeping continuity over cold-starting another agent.');
  }
  return lines;
}

function summarizeProviderBudgets(limits, settings, now = Date.now()) {
  const norm = normalizeBudgetSettings(settings);
  const pools = [
    { key: 'claude', label: 'Claude', provider: 'claude', model: null },
    { key: 'agy:gemini', label: 'Antigravity (Gemini)', provider: 'agy', model: 'gemini' },
    { key: 'agy:3p', label: 'Antigravity (3P)', provider: 'agy', model: 'claude' },
    { key: 'codex', label: 'Codex', provider: 'codex', model: null }
  ];
  const items = pools.map(p => {
    const b = evaluatePoolBudget(p.provider, p.model, limits, { settings: norm, now });
    return {
      key: p.key,
      label: p.label,
      provider: p.provider,
      advice: b.advice,
      reason: b.reason,
      shortUsedPct: b.short?.usedPct ?? null,
      shortRemPct: b.short?.remPct ?? null,
      shortResetAt: b.short?.resetAt ?? null,
      shortResetsIn: b.short?.resetsIn ?? null,
      shortPaceRatio: b.shortPaceRatio,
      weeklyUsedPct: b.weekly?.usedPct ?? null,
      weeklyRemPct: b.weekly?.remPct ?? null,
      weeklyResetAt: b.weekly?.resetAt ?? null,
      weeklyResetsIn: b.weekly?.resetsIn ?? null,
      weeklySurplusPct: b.weeklySurplusPct
    };
  });
  const rankOrder = { prefer: 0, normal: 1, spread: 2, conserve: 3, avoid: 4, exhausted: 5 };
  const recommended = items
    .filter(i => i.shortRemPct !== null || i.weeklyRemPct !== null)
    .sort((a, b) => (rankOrder[a.advice] ?? 9) - (rankOrder[b.advice] ?? 9) || (b.shortRemPct ?? 0) - (a.shortRemPct ?? 0))[0] || null;
  return {
    settings: norm,
    pools: items,
    recommendedPool: recommended ? { key: recommended.key, label: recommended.label, advice: recommended.advice, reason: recommended.reason } : null
  };
}

module.exports = {
  VALID_STRATEGIES,
  VALID_PREFS,
  normalizeBudgetSettings,
  evaluatePoolBudget,
  formatBudgetForJudge,
  buildJudgeBudgetGuidance,
  summarizeProviderBudgets
};

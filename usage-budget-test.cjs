'use strict';
const assert = require('node:assert/strict');
const {
  normalizeBudgetSettings,
  evaluatePoolBudget,
  formatBudgetForJudge,
  buildJudgeBudgetGuidance,
  summarizeProviderBudgets
} = require('./usage-budget.cjs');

const NOW = Date.parse('2026-12-16T03:45:00+09:00');
const H = 3600 * 1000;
const D = 24 * H;

// 1. Settings normalization & defaults
const def = normalizeBudgetSettings(null);
assert.equal(def.strategy, 'balanced');
assert.equal(def.considerResetTime, true);
assert.equal(def.considerWeekly, true);
assert.equal(def.considerContext, true);
assert.equal(def.autoResumeOnReset, true);
assert.equal(def.familyPrefs.claude, 'balanced');

const bad = normalizeBudgetSettings({ strategy: 'invalid', familyPrefs: { claude: 'active', codex: 'bogus' } });
assert.equal(bad.strategy, 'balanced');
assert.equal(bad.familyPrefs.claude, 'active');
assert.equal(bad.familyPrefs.codex, 'balanced');

// 1b. Empty limits (no limits-*.json yet) must not throw
const bEmpty = evaluatePoolBudget('claude', 'opus', {}, { now: NOW });
assert.equal(bEmpty.advice, 'normal');
assert.equal(bEmpty.shortPaceRatio, null);
const sumEmpty = summarizeProviderBudgets({}, null, NOW);
assert.equal(sumEmpty.recommendedPool, null);

// 2. Exhausted 5h window -> advice: exhausted
const limExhausted = { claude: { windows: { five_hour: { utilization: 1, resets_at: NOW + 2 * H }, seven_day: { utilization: 0.45, resets_at: NOW + 3 * D } } } };
const bEx = evaluatePoolBudget('claude', 'opus', limExhausted, { now: NOW });
assert.equal(bEx.advice, 'exhausted');

// 3. 90%+ used with >= 60m left -> advice: avoid
const limAvoid = { claude: { windows: { five_hour: { utilization: 0.92, resets_at: NOW + 90 * 60000 }, seven_day: { utilization: 0.40, resets_at: NOW + 4 * D } } } };
const bAvoid = evaluatePoolBudget('claude', 'sonnet', limAvoid, { now: NOW });
assert.equal(bAvoid.advice, 'avoid');

// 4. 90%+ used with <= 20m left (reset imminent!) -> advice: prefer (use remaining!)
const limImminent = { claude: { windows: { five_hour: { utilization: 0.90, resets_at: NOW + 15 * 60000 }, seven_day: { utilization: 0.40, resets_at: NOW + 4 * D } } } };
const bImm = evaluatePoolBudget('claude', 'sonnet', limImminent, { now: NOW });
assert.equal(bImm.advice, 'prefer');
assert.match(bImm.reason, /초기화 임박/);

// 5. 80%+ used with >= 2h left -> advice: conserve
const limConserve = { claude: { windows: { five_hour: { utilization: 0.82, resets_at: NOW + 2.5 * H }, seven_day: { utilization: 0.40, resets_at: NOW + 4 * D } } } };
const bCons = evaluatePoolBudget('claude', 'opus', limConserve, { now: NOW });
assert.equal(bCons.advice, 'conserve');

// 6. Weekly scarce (<=15% rem, >12h left) overrides abundant 5h -> advice: conserve
const limWeeklyLow = { codex: { windows: { five_hour: { utilization: 0.05, resets_at: NOW + 4 * H }, seven_day: { utilization: 0.89, resets_at: NOW + 3.5 * D } } } };
const bWkLow = evaluatePoolBudget('codex', 'gpt-6.3-astra', limWeeklyLow, { now: NOW });
assert.equal(bWkLow.advice, 'conserve');
assert.match(bWkLow.reason, /주간 한도/);

// 7. Fast burn pace (50% used in only 1h elapsed = 20% of 5h -> pace 2.5x) -> advice: spread
const limFastBurn = { claude: { windows: { five_hour: { utilization: 0.50, resets_at: NOW + 4 * H }, seven_day: { utilization: 0.50, resets_at: NOW + 3.5 * D } } } };
const bFast = evaluatePoolBudget('claude', 'sonnet', limFastBurn, { now: NOW });
assert.equal(bFast.advice, 'spread');
assert.ok(bFast.shortPaceRatio >= 2.0);

// 8. Abundant weekly surplus (+20%p vs time left) + healthy 5h -> advice: prefer
const limSurplus = { claude: { windows: { five_hour: { utilization: 0.15, resets_at: NOW + 4 * H }, seven_day: { utilization: 0.30, resets_at: NOW + 2 * D } } } };
const bSurplus = evaluatePoolBudget('claude', 'opus', limSurplus, { now: NOW });
assert.equal(bSurplus.advice, 'prefer');
assert.ok(bSurplus.weeklySurplusPct >= 15);

// 9. Antigravity gemini vs 3p pool separation & judge formatting
const limAgy = {
  agy: {
    windows: {
      'gemini-5h': { utilization: 0.09, resets_at: NOW + 1 * H },
      'gemini-weekly': { utilization: 0.60, resets_at: NOW + 4 * D },
      '3p-5h': { utilization: 0.0, resets_at: NOW + 4 * H },
      '3p-weekly': { utilization: 0.50, resets_at: NOW + 4 * D }
    }
  }
};
const bGem = evaluatePoolBudget('agy', 'gemini-4-neon-high', limAgy, { now: NOW });
const line = formatBudgetForJudge(bGem, { hasWarmContext: true });
assert.match(line, /5h 91%/);
assert.match(line, /wk 40%/);
assert.match(line, /ctx:warm/);

// 10. Judge guidance and provider summary
const guide = buildJudgeBudgetGuidance({ strategy: 'balanced', considerContext: true }).join('\n');
assert.match(guide, /NEVER override explicit user naming/);
assert.match(guide, /ctx:warm/);

const summary = summarizeProviderBudgets({ ...limExhausted, ...limAgy, ...limWeeklyLow }, { strategy: 'balanced' }, NOW);
assert.equal(summary.pools.length, 4);
assert.ok(summary.recommendedPool && summary.recommendedPool.key.startsWith('agy:'), 'recommends healthy agy pool while claude is exhausted');

console.log('Passed: usage-budget pacing, reset-imminent boost, weekly guard, burn-rate spread, agy pool split, and judge formatting.');

'use strict';
const fs = require('node:fs');
const path = require('node:path');

function readLimits(localDir) {
  const limits = {};
  for (const name of fs.readdirSync(localDir).filter(file => /^limits-[a-z]+\.json$/.test(file))) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(localDir, name), 'utf8'));
      for (const window of Object.values(data.windows || {})) {
        if (!window || typeof window !== 'object') continue;
        const resetAt = parseQuotaResetAt(window.resets_at ?? window.resetsAt);
        if (Number.isFinite(resetAt)) window.resets_at = resetAt;
      }
      if (data.provider) limits[data.provider] = data;
    } catch {}
  }
  return limits;
}

function parseQuotaResetAt(raw) {
  if (typeof raw === 'number' || (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim()))) {
    const number = Number(raw);
    return number > 0 && Number.isFinite(number) ? (number < 1e12 ? number * 1000 : number) : NaN;
  }
  return typeof raw === 'string' ? Date.parse(raw) : NaN;
}

function limitResetAt(localDir, provider) {
  const windows = Object.values(readLimits(localDir)[provider]?.windows || {});
  const times = windows.filter(w => Number(w?.utilization) >= 1).map(w => {
    const raw = w.resets_at ?? w.resetsAt;
    return parseQuotaResetAt(raw);
  }).filter(ms => Number.isFinite(ms) && ms > Date.now());
  return times.length ? Math.max(...times) + 30000 : 0;
}

function agentQuotaSummary(provider, model, limits) {
  const raw = limits?.[provider]?.windows;
  if (!raw || typeof raw !== 'object') return null;
  let pairs;
  if (provider === 'agy') {
    const isGemini = !model || /gemini/i.test(model);
    pairs = isGemini
      ? [['five_hour', raw['gemini-5h']], ['seven_day', raw['gemini-weekly']]]
      : [['five_hour', raw['3p-5h']], ['seven_day', raw['3p-weekly']]];
  } else {
    pairs = Object.entries(raw);
  }
  const windows = {};
  let min = null, anyUnknown = false, anyEstimated = false;
  const now = Date.now();
  for (const [k, w] of pairs) {
    if (!w || typeof w !== 'object') continue;
    const rawReset = w.resets_at ?? w.resetsAt;
    const ms = parseQuotaResetAt(rawReset);
    const expired = Number.isFinite(ms) && ms <= now;
    const hasUtil = w.utilization !== null && w.utilization !== undefined && Number.isFinite(Number(w.utilization));
    const rem = expired ? 100 : hasUtil ? Math.max(0, Math.min(100, Math.round(100 - Number(w.utilization) * 100))) : 100;
    const source = !hasUtil && !expired ? 'unknown' : expired ? 'reset_estimated' : 'measured';
    if (source === 'unknown') anyUnknown = true;
    else if (source === 'reset_estimated') anyEstimated = true;
    let resetsIn;
    if (expired) resetsIn = 'reset';
    else if (Number.isFinite(ms) && ms > now) {
      const mins = Math.max(1, Math.round((ms - now) / 60000));
      resetsIn = mins < 60
        ? mins + 'm'
        : mins < 1440
          ? Math.floor(mins / 60) + 'h' + (mins % 60 ? mins % 60 + 'm' : '')
          : Math.floor(mins / 1440) + 'd' + Math.floor((mins % 1440) / 60) + 'h';
    }
    windows[k] = { remaining: rem + '%', source, ...(resetsIn ? { resetsIn } : {}) };
    min = min === null ? rem : Math.min(min, rem);
  }
  const confidence = anyUnknown ? 'unknown' : anyEstimated ? 'estimated' : 'measured';
  return min === null ? null : { minRemainingPct: min, confidence, windows };
}

function formatLimitsContext(localDir, limits = readLimits(localDir)) {
  const out = {};
  for (const [provider, data] of Object.entries(limits)) {
    if (!data?.windows || typeof data.windows !== 'object') continue;
    const wins = {};
    for (const [k, w] of Object.entries(data.windows)) {
      if (!w || typeof w !== 'object') continue;
      const raw = w.resets_at ?? w.resetsAt;
    const ms = parseQuotaResetAt(raw);
      const expired = Number.isFinite(ms) && ms <= Date.now();
      const rem = expired ? 100 : Math.max(0, Math.min(100, Math.round(100 - (Number(w.utilization) || 0) * 100)));
      const resets = expired
        ? 'reset'
        : Number.isFinite(ms)
          ? 'in ' + (ms - Date.now() >= 86400000 ? Math.floor((ms - Date.now()) / 86400000) + 'd ' : '') + Math.floor(((ms - Date.now()) % 86400000) / 3600000) + 'h ' + Math.floor(((ms - Date.now()) % 3600000) / 60000) + 'm'
          : undefined;
      wins[k] = { remaining: rem + '%', ...(resets ? { resets } : {}) };
    }
    if (Object.keys(wins).length) out[provider] = wins;
  }
  if (!Object.keys(out).length) return '';
  const text = Object.entries(out).map(([provider, wins]) => provider + ' ' + Object.entries(wins).map(([k, w]) => k + ' ' + w.remaining + (w.resets ? ' (' + w.resets + ')' : '')).join(', ')).join(' | ');
  return ' Quota remaining: ' + text + '.';
}

const SERVICE_STATUS_SOURCES = {
  codex: { kind: 'statuspage', url: 'https://status.openai.com/api/v2/status.json', pageUrl: 'https://status.openai.com/' },
  claude: { kind: 'statuspage', url: 'https://status.claude.com/api/v2/status.json', pageUrl: 'https://status.claude.com/' },
  agy: { kind: 'gcp', url: 'https://status.cloud.google.com/incidents.json', pageUrl: 'https://status.cloud.google.com/' }
};

function parseStatusPage(data, fallbackUrl) {
  const indicator = String(data?.status?.indicator || 'unknown').toLowerCase();
  const description = String(data?.status?.description || '').trim() || (indicator === 'none' ? 'All Systems Operational' : 'Status unknown');
  return {
    indicator,
    description,
    url: String(data?.page?.url || fallbackUrl),
    updatedAt: String(data?.page?.updated_at || new Date().toISOString())
  };
}

function parseGcpIncidents(arr, fallbackUrl) {
  const list = Array.isArray(arr) ? arr : [];
  const aiPattern = /gemini|vertex|ai studio|generative|google ai/i;
  const active = list.filter(inc => {
    if (!inc || inc.end) return false;
    const products = Array.isArray(inc.affected_products) ? inc.affected_products.map(p => p?.title || p?.current_title || '').join(' ') : '';
    return aiPattern.test(`${inc.service_name || ''} ${products} ${inc.external_desc || ''}`);
  });
  if (!active.length) {
    return { indicator: 'none', description: 'All Systems Operational', url: fallbackUrl, updatedAt: new Date().toISOString() };
  }
  const rank = inc => (inc.severity === 'high' || inc.status_impact === 'SERVICE_OUTAGE') ? 3 : (inc.severity === 'medium' || inc.status_impact === 'SERVICE_DISRUPTION') ? 2 : 1;
  active.sort((a, b) => rank(b) - rank(a));
  const top = active[0];
  const r = rank(top);
  const indicator = r === 3 ? 'critical' : r === 2 ? 'major' : 'minor';
  const rawDesc = top.most_recent_update?.text || top.external_desc || 'Active incident';
  const desc = (top.service_name ? top.service_name + ': ' : '') + String(rawDesc).replace(/\s+/g, ' ').trim();
  const uri = top.uri ? (String(top.uri).startsWith('/') ? top.uri : '/' + top.uri) : '';
  return {
    indicator,
    description: desc.slice(0, 140),
    url: uri ? 'https://status.cloud.google.com' + uri : fallbackUrl,
    updatedAt: String(top.modified || top.begin || new Date().toISOString())
  };
}

function readServiceStatus(localDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(localDir, 'service-status.json'), 'utf8'));
    const providers = raw?.providers && typeof raw.providers === 'object' ? raw.providers : raw;
    if (!providers || typeof providers !== 'object') return {};
    const out = {};
    for (const key of Object.keys(SERVICE_STATUS_SOURCES)) {
      if (providers[key] && typeof providers[key] === 'object') out[key] = providers[key];
    }
    return out;
  } catch {
    return {};
  }
}

async function refreshServiceStatus(localDir, options = {}) {
  const { force = false, ttlMs = 3 * 60 * 1000, timeoutMs = 5000, fetchImpl = globalThis.fetch } = options;
  const file = path.join(localDir, 'service-status.json');
  let cached = {};
  let fetchedAt = 0;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    fetchedAt = Number(raw?.fetchedAt || 0);
    cached = raw?.providers && typeof raw.providers === 'object' ? raw.providers : {};
  } catch {}
  if (!force && fetchedAt && Date.now() - fetchedAt < ttlMs && Object.keys(cached).length) return cached;
  if (typeof fetchImpl !== 'function') return cached;

  const entries = await Promise.all(Object.entries(SERVICE_STATUS_SOURCES).map(async ([provider, src]) => {
    try {
      const res = await fetchImpl(src.url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res?.ok) throw Error('HTTP ' + (res?.status || 'error'));
      const data = await res.json();
      if (src.kind === 'gcp' ? !Array.isArray(data) : typeof data?.status?.indicator !== 'string') throw Error('Invalid service status response');
      const parsed = src.kind === 'gcp' ? parseGcpIncidents(data, src.pageUrl) : parseStatusPage(data, src.pageUrl);
      return [provider, { ...parsed, checkFailed: false, lastSuccessAt: new Date().toISOString() }];
    } catch {
      const last = cached[provider];
      return [provider, {
        ...(last || { indicator: 'unknown', description: '상태 확인 실패', url: src.pageUrl }),
        checkFailed: true,
        lastSuccessAt: last?.lastSuccessAt ?? null
      }];
    }
  }));
  const providers = Object.fromEntries(entries);
  try {
    fs.writeFileSync(file, JSON.stringify({ fetchedAt: Date.now(), providers }, null, 2));
  } catch {}
  return providers;
}

module.exports = {
  readLimits,
  parseQuotaResetAt,
  limitResetAt,
  agentQuotaSummary,
  formatLimitsContext,
  parseStatusPage,
  parseGcpIncidents,
  readServiceStatus,
  refreshServiceStatus
};

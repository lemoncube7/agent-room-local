'use strict';
// @arch 06#상태-응답-줄이기
// Independent project status & lineage engine (#8211, integrated with #144 status board).
// Reads existing docs (docs/improvement-priorities.md, docs/architecture/08-decisions.md, CHANGELOG.md, VERSION),
// room-scoped SQLite tables (work_units, handoff_tasks, messages, agent_questions, arch_notes, verification_cache,
// optional project_links), and git history (cached by HEAD SHA, windowsHide:true) without duplicating source data.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const gitRepoCache = new Map(); // repoRoot -> { head, devVersion, commits, bySha, byShort, tagVersionBySha, commitsBySeq }
const docFileCache = new Map(); // filePath -> { mtimeMs, size, parsed }
const MAX_CACHE_ENTRIES = 64;

const STOP_WORDS = new Set([
  '기능', '개선', '구현', '수정', '추가', '정리', '확인', '검증', '작업', '요청', '진행', '완료', '단계',
  '방별', '화면', '문서', '기록', '자동', '관리', '설정', '처리', '지원', '보완', '적용', '유지', '기존',
  '전체', '상태', '기반', '통합', '연결', '사용', '사용자', '에이전트', '프로젝트', '테스트', '시험', '배포',
  'and', 'the', 'for', 'with', 'from', 'that', 'this', 'test', 'fix', 'feat', 'docs'
]);

const UNVERIFIED_HINT_RE = /확인\s*못\s*함|실제\s*기기\s*부재/i;
const META_CHECKLIST_RE = /^(?:조사|답변|보고|질문|결정\s*반영|감독|위임|통합|조율)\s*[:：]/;
const PLAN_EN_ALIASES = [
  { ko: /회의|의견|토론/, en: ['meeting', 'opinion', 'disagreement', 'participants'] },
  { ko: /배정|판정|순위/, en: ['judge', 'assignment', 'recheck', 'rank', 'quota', 'budget', 'ephemeral'] },
  { ko: /교차\s*검토/, en: ['review', 'cross', 'verify', 'cache', 'verdict'] },
  { ko: /컨텍스트|절약|가벼운|질의/, en: ['context', 'clip', 'prompt', 'dedup', 'optimization', 'simple'] },
  { ko: /모델|성과|개입|효율/, en: ['model', 'efficiency', 'stats', 'intervention', 'bytasktype', 'recommend', '추천'] },
  { ko: /공동|편집|커밋|보호/, en: ['git', 'guard', 'scope', 'conflict', 'baseline'] },
  { ko: /단기|장기|경로|통일|결정/, en: ['horizon', 'arch', 'decision', 'root'] },
  { ko: /감독|인계|호출|위임|서브에이전트/, en: ['supervisor', 'role', 'separation', 'delegate', 'handoff', 'stall', 'resume'] },
  { ko: /종료|체크리스트|일치/, en: ['integrity', 'close', 'work', 'unit', 'checklist'] },
  { ko: /성능|전환|긴\s*대화|분리|재검토/, en: ['bench', 'long', 'state', 'split', 'perf'] },
  { ko: /원격|장애|복귀|휴대폰/, en: ['remote', 'push', 'pwa', 'tunnel', 'recovery', 'spool'] },
  { ko: /다중|협업/, en: ['shared', 'mesh', 'sync', 'witness', 'election'] },
  { ko: /질문|승인|화면|진행\s*과정/, en: ['question', 'approval', 'timeline', 'rotate', 'important'] }
];

function expandPlanTokens(plan) {
  const base = tokenize(plan?.title || '');
  const extra = [];
  const src = String(plan?.title || '');
  for (const row of PLAN_EN_ALIASES) {
    if (row.ko.test(src)) extra.push(...row.en);
  }
  return [...new Set([...base, ...extra])];
}

function isMultiTopicChecklistItem(item) {
  if (!item) return false;
  const text = String(item.text || '');
  if (extractPlanRankRefs(text).length >= 2) return true;
  if (text.split(/[·,]/).length >= 4) return true;
  return false;
}

const SHARED_GENERIC_FILES = new Set([
  'hub.cjs', 'index.html', 'bridge.cjs', 'managed-codex.cjs', 'db.cjs', 'remote-sync.cjs',
  'handler.mjs', 'page.html', 'worker.mjs', 'meeting-participants-test.cjs',
  'room-mcp-test.cjs', 'smoke-test.cjs', 'flow-regression-test.cjs', 'doc-sync-test.cjs',
  'naming-test.cjs', 'window-hide-test.cjs', 'work-unit-test.cjs', 'remote-site/smoke-test.mjs',
  'smoke-test.mjs', 'release.ps1', 'architecture.md', 'changelog.md',
  '02-database.md', '03-agents-tags-coordination.md', '06-ui-update.md', '08-decisions.md', '09-glossary.md'
]);

function isDirectCommitForPlan(sha, plan, planTitleTokens, planExpandedTokens, evidenceText, gitIndex, uniquePlanFiles = null, minKeywordHits = 2) {
  const c = gitIndex?.byShort?.get(sha);
  if (!c) return false;
  // 1) Inline Korean note immediately after "sha(...)" in checklist evidence
  if (evidenceText) {
    const inlineMatch = String(evidenceText).match(new RegExp(sha + '\\s*\\(([^)]+)\\)', 'i'));
    if (inlineMatch && overlapScore(planTitleTokens, tokenize(inlineMatch[1])) >= minKeywordHits) return true;
  }
  // 2) Changed files in this commit directly match a feature-specific file unique to THIS plan
  if (Array.isArray(c.files) && c.files.length) {
    const planFileStems = uniquePlanFiles || new Set(
      (plan.testRefs || []).flatMap(f => [f.toLowerCase(), f.toLowerCase().replace(/-test\.(?:cjs|mjs)$/, '.cjs')])
        .filter(f => !SHARED_GENERIC_FILES.has(f))
    );
    for (const f of c.files) {
      const base = path.basename(f).toLowerCase();
      if (!SHARED_GENERIC_FILES.has(base) && planFileStems.has(base)) return true;
    }
  }
  // 3) Commit subject directly matches plan's Korean tokens or English aliases
  const subjTokens = tokenize(c.subject);
  if (overlapScore(planTitleTokens, subjTokens) >= minKeywordHits) return true;
  const enOnly = planExpandedTokens.filter(t => /^[a-z0-9]+$/.test(t));
  if (overlapScore(enOnly, subjTokens) >= 2) return true;
  return false;
}
const DEPLOY_ONLY_ITEM_RE = /통합|배포|설치|아침\s*요약/i;
const VALID_FILTERS = new Set(['all', 'in_progress', 'pending_deploy', 'needs_user', 'done', 'remaining']);

function clearLedgerCache() {
  gitRepoCache.clear();
  docFileCache.clear();
}

function trimMap(map) {
  while (map.size > MAX_CACHE_ENTRIES) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

function parseSemver(ver) {
  const m = String(ver || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareSemver(a, b) {
  const pa = parseSemver(a), pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function normalizeVersion(ver) {
  const m = String(ver || '').trim().replace(/^v/i, '').match(/^(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

function uniqueSorted(arr, numeric = false) {
  const set = [...new Set(arr.filter(v => v !== null && v !== undefined && v !== ''))];
  return numeric ? set.sort((a, b) => Number(a) - Number(b)) : set;
}

function tokenize(text) {
  const cleaned = String(text || '').toLowerCase().replace(/[^0-9a-z가-힣]+/g, ' ');
  const out = [];
  for (let w of cleaned.split(/\s+/)) {
    if (w.length >= 3 && /[가-힣]$/.test(w)) {
      w = w.replace(/(?:에서|으로|까지|부터|과|와|은|는|이|가|을|를|의|에|로)$/, '');
    }
    if (w.length >= 2 && !STOP_WORDS.has(w)) out.push(w);
  }
  return [...new Set(out)];
}

function readCachedFile(filePath, parser) {
  if (!filePath) return null;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }
  const cached = docFileCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.parsed;
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { return null; }
  const parsed = parser(raw, filePath);
  docFileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
  trimMap(docFileCache);
  return parsed;
}

function gitRun(repoRoot, args, timeout = 5000) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout
  }).trim();
}

function loadGitIndex(repoRoot) {
  if (!repoRoot || !fs.existsSync(repoRoot)) {
    return { ok: false, head: null, devVersion: null, commits: [], bySha: new Map(), byShort: new Map(), commitsBySeq: new Map() };
  }
  let head = null;
  try { head = gitRun(repoRoot, ['rev-parse', 'HEAD'], 3000); } catch { head = null; }
  const versionFile = path.join(repoRoot, 'VERSION');
  const devVersion = readCachedFile(versionFile, raw => normalizeVersion(raw)) || null;
  if (!head) {
    return { ok: false, head: null, devVersion, commits: [], bySha: new Map(), byShort: new Map(), commitsBySeq: new Map() };
  }
  const cacheKey = path.resolve(repoRoot);
  const cached = gitRepoCache.get(cacheKey);
  if (cached && cached.head === head && cached.devVersion === devVersion) return cached;

  let logOut = '';
  try {
    logOut = gitRun(repoRoot, ['log', '-n', '350', '--name-only', '--format=@@@%H%x1f%h%x1f%cI%x1f%s'], 6000);
  } catch { logOut = ''; }

  let tagOut = '';
  try {
    tagOut = gitRun(repoRoot, ['tag', '--list', 'v*', '--format=%(refname:short)%09%(objectname)%09%(*objectname)'], 5000);
  } catch { tagOut = ''; }

  const tagByFullSha = new Map();
  if (tagOut) {
    for (const line of tagOut.split(/\r?\n/)) {
      const [tagName, objSha, peeledSha] = line.split('\t');
      const v = normalizeVersion(tagName);
      if (!v) continue;
      const targetSha = (peeledSha || objSha || '').trim();
      if (!targetSha) continue;
      const prev = tagByFullSha.get(targetSha);
      if (!prev || (compareSemver(v, prev) ?? 0) < 0) tagByFullSha.set(targetSha, v);
    }
  }

  const commits = [];
  const bySha = new Map();
  const byShort = new Map();
  const commitsBySeq = new Map();

  // Walk newest -> oldest. Track release boundaries from both semver tags and Release commits, plus changed files.
  const parsed = [];
  let curCommit = null;
  for (const rawLine of (logOut ? logOut.split(/\r?\n/) : [])) {
    if (rawLine.startsWith('@@@')) {
      const [sha, shortSha, date, ...subjParts] = rawLine.slice(3).split('\x1f');
      const subject = subjParts.join('\x1f').trim();
      const isChangelogFix = /^CHANGELOG\b/i.test(subject);
      const relMatch = !isChangelogFix && subject.match(/^(?:(?:chore|feat|build|docs):\s*)?(?:release\s+)?v?(\d+\.\d+\.\d+)\b/i);
      const taggedVer = tagByFullSha.get(sha) || null;
      const releaseVer = taggedVer || (relMatch ? normalizeVersion(relMatch[1]) : null);
      curCommit = { sha, short: shortSha || sha.slice(0, 7), date, subject, releaseVer, isReleaseCommit: Boolean(relMatch || taggedVer), isChangelogFix, files: [] };
      parsed.push(curCommit);
    } else if (curCommit && rawLine.trim()) {
      curCommit.files.push(rawLine.trim());
    }
  }

  // Assign each commit the earliest release version at or above it in linear history.
  let enclosingRelease = null;
  for (let i = 0; i < parsed.length; i++) {
    const c = parsed[i];
    if (c.releaseVer) enclosingRelease = c.releaseVer;
    c.firstVersion = enclosingRelease; // null if commit sits above the latest Release commit/tag
    commits.push(c);
    bySha.set(c.sha, c);
    byShort.set(c.short, c);
    byShort.set(c.sha.slice(0, 7), c);
    for (const m of c.subject.matchAll(/#(\d{2,6})\b/g)) {
      const num = Number(m[1]);
      if (!commitsBySeq.has(num)) commitsBySeq.set(num, []);
      commitsBySeq.get(num).push(c);
    }
  }

  const entry = {
    ok: true,
    head,
    devVersion,
    commits,
    bySha,
    byShort,
    commitsBySeq,
    tagContainsCache: new Map()
  };
  gitRepoCache.set(cacheKey, entry);
  trimMap(gitRepoCache);
  return entry;
}

function resolveCommitVersion(gitIndex, repoRoot, sha) {
  if (!gitIndex?.ok || !sha) return null;
  const hit = gitIndex.bySha.get(sha) || gitIndex.byShort.get(sha.slice(0, 7));
  if (hit && hit.firstVersion) return hit.firstVersion;
  if (hit && hit.firstVersion === null) {
    // Commit is newer than the latest Release commit/tag -> belongs to devVersion (ahead of installed)
    return gitIndex.devVersion || null;
  }
  // Older commit outside top 500: fall back to git tag --contains (cached per SHA)
  const key = sha.slice(0, 12);
  if (gitIndex.tagContainsCache.has(key)) return gitIndex.tagContainsCache.get(key);
  let ver = null;
  try {
    const out = gitRun(repoRoot, ['tag', '--contains', sha, '--list', 'v*', '--sort=v:refname'], 3000);
    const first = out.split(/\r?\n/).map(normalizeVersion).find(Boolean);
    if (first) ver = first;
  } catch {}
  gitIndex.tagContainsCache.set(key, ver);
  return ver;
}

function parsePrioritiesDoc(raw, filePath) {
  const items = [];
  const relDoc = 'docs/improvement-priorities.md';
  const sections = raw.split(/(?=<a id="p\d+"><\/a>)/);
  for (const sec of sections) {
    const aMatch = sec.match(/<a id="(p\d+)"><\/a>/);
    const hMatch = sec.match(/###\s+(\d+)\.\s+([^\r\n]+)/);
    if (!aMatch || !hMatch) continue;
    const id = aMatch[1];
    const rank = Number(hMatch[1]);
    const title = hMatch[2].trim();
    const reasonMatch = sec.match(/\*\*내용과 이유\*\*\s*([^\r\n]+)/);
    const verifyMatch = sec.match(/\*\*검증 기준\*\*\s*([^\r\n]+)/);
    const discussMatch = sec.match(/\*\*사용자와 논의할 점\*\*\s*([^\r\n]+)/);
    const seqRefs = uniqueSorted([...sec.matchAll(/#(\d{3,6})\b/g)].map(m => Number(m[1])), true);
    const testRefs = uniqueSorted([...sec.matchAll(/\b([a-z0-9-]+-test\.(?:cjs|mjs))\b/gi)].map(m => m[1]));
    const docRefs = uniqueSorted([...sec.matchAll(/\b(docs\/[a-z0-9/_-]+\.md|ARCHITECTURE\.md|0\d-[a-z-]+\.md)\b/gi)].map(m => m[1]));
    items.push({
      id,
      rank,
      title,
      purpose: reasonMatch ? reasonMatch[1].trim() : '',
      verifySpec: verifyMatch ? verifyMatch[1].trim() : '',
      openQuestions: discussMatch ? discussMatch[1].trim() : '',
      planSource: { doc: relDoc, anchor: id },
      seqRefs,
      testRefs,
      docRefs,
      tokens: tokenize(title + ' ' + (reasonMatch?.[1] || ''))
    });
  }
  // Fallback: if no <a id="pN"> blocks, parse markdown table rows "| N | [Title](#pN) | ..."
  if (!items.length) {
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\|\s*(\d+)\s*\|\s*\[([^\]]+)\]\(#([^)]+)\)\s*\|/);
      if (!m) continue;
      items.push({
        id: m[3].trim(),
        rank: Number(m[1]),
        title: m[2].trim(),
        purpose: '',
        verifySpec: '',
        openQuestions: '',
        planSource: { doc: relDoc, anchor: m[3].trim() },
        seqRefs: [],
        testRefs: [],
        docRefs: [],
        tokens: tokenize(m[2])
      });
    }
  }
  return items.sort((a, b) => a.rank - b.rank);
}

function parseDecisionsDoc(raw, filePath) {
  const entries = [];
  let section = '';
  for (const line of raw.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) { section = h[1].trim(); continue; }
    const item = line.match(/^\s*-\s+\*\*([^*]+)\*\*\s*(?:—|--|-|:)\s*(.+)$/);
    if (!item) continue;
    const title = item[1].trim();
    const detail = item[2].trim();
    const seqs = uniqueSorted([...detail.matchAll(/#(\d{3,6})\b/g)].map(m => Number(m[1])), true);
    const commits = uniqueSorted([...detail.matchAll(/\b([0-9a-f]{7,40})\b/g)].map(m => m[1].slice(0, 7)));
    const kind = /방향/.test(section) ? 'direction'
      : /예정/.test(section) ? 'planned'
      : /보류/.test(section) ? 'deferred'
      : /끝난|완료|대체/.test(section) ? 'done'
      : /하지\s*않기|안\s*함/.test(section) ? 'rejected'
      : 'other';
    entries.push({
      section,
      kind,
      title,
      detail,
      seqs,
      commits,
      doc: filePath.includes('agent-room-release') ? 'docs/architecture/08-decisions.md' : 'docs/architecture/08-decisions.md',
      tokens: tokenize(title + ' ' + detail)
    });
  }
  return entries;
}

function parseChangelogDoc(raw) {
  const versions = [];
  let cur = null;
  for (const line of raw.split(/\r?\n/)) {
    const h = line.match(/^##\s+v?(\d+\.\d+\.\d+)/i);
    if (h) {
      cur = { version: h[1], bullets: [] };
      versions.push(cur);
      continue;
    }
    if (cur && /^\s*-\s+/.test(line)) cur.bullets.push(line.replace(/^\s*-\s+/, '').trim());
  }
  return versions;
}

function extractCommitShas(text, gitIndex) {
  if (!text || !gitIndex?.ok) return [];
  const found = [];
  for (const m of String(text).matchAll(/\b([0-9a-f]{7,40})\b/g)) {
    const raw = m[1];
    const hit = gitIndex.bySha.get(raw) || gitIndex.byShort.get(raw.slice(0, 7));
    if (hit) found.push(hit.short);
  }
  return uniqueSorted(found);
}

function extractTestFiles(text) {
  if (!text) return [];
  const out = [];
  for (const m of String(text).matchAll(/\b([a-z0-9_-]+-test(?:\.(?:cjs|mjs))?)\b/gi)) {
    let name = m[1];
    if (!/\.(?:cjs|mjs)$/i.test(name)) name += '.cjs';
    out.push(name);
  }
  return uniqueSorted(out);
}

function extractDocRefs(text) {
  if (!text) return [];
  const out = [];
  for (const m of String(text).matchAll(/\b((?:docs\/(?:architecture\/)?)?0\d-[a-z-]+\.md|ARCHITECTURE\.md|CHANGELOG\.md|docs\/improvement-[a-z-]+\.md)\b/gi)) {
    out.push(m[1]);
  }
  return uniqueSorted(out);
}

function extractPlanRankRefs(text) {
  // Matches "(1·2·8)", "(4·9·12·13·15·16·17)", "(5)", "(#p3, #p7)"
  const ranks = [];
  const s = String(text || '');
  for (const m of s.matchAll(/\(([0-9]{1,2}(?:\s*[·,]\s*[0-9]{1,2})*)\)/g)) {
    for (const n of m[1].split(/[·,]/)) {
      const val = Number(n.trim());
      if (val >= 1 && val <= 30) ranks.push(val);
    }
  }
  for (const m of s.matchAll(/#p(\d{1,2})\b/gi)) {
    const val = Number(m[1]);
    if (val >= 1 && val <= 30) ranks.push(val);
  }
  return uniqueSorted(ranks, true);
}

function hasTable(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  } catch { return false; }
}

function tableColumns(db, name) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map(c => c.name));
  } catch { return new Set(); }
}

function createProjectLinksTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_links(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_id TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    relation TEXT NOT NULL DEFAULT 'implements',
    confidence TEXT NOT NULL DEFAULT 'linked',
    evidence TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(room, source_type, source_id, target_type, target_id, relation)
  );
  CREATE INDEX IF NOT EXISTS idx_project_links_room ON project_links(room, source_type, source_id);`);
}

function linkEntities(db, { room, sourceType, sourceId, targetType, targetId, relation = 'implements', confidence = 'linked', evidence = null } = {}) {
  if (!db || !room || !sourceType || !sourceId || !targetType || !targetId) return false;
  createProjectLinksTable(db);
  db.prepare(`INSERT INTO project_links(room,source_type,source_id,target_type,target_id,relation,confidence,evidence,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(room,source_type,source_id,target_type,target_id,relation)
    DO UPDATE SET confidence=excluded.confidence, evidence=COALESCE(excluded.evidence, project_links.evidence)`)
    .run(room, String(sourceType), String(sourceId), String(targetType), String(targetId), String(relation), String(confidence), evidence ? String(evidence).slice(0, 400) : null, new Date().toISOString());
  return true;
}

function overlapScore(tokensA, tokensB) {
  if (!tokensA.length || !tokensB.length) return 0;
  const setB = new Set(tokensB);
  let hits = 0;
  for (const t of tokensA) if (setB.has(t)) hits++;
  return hits;
}

function loadRoomDbContext(db, room) {
  const empty = {
    horizon: 'long',
    membersById: new Map(),
    units: [],
    unitsBySeq: new Map(),
    tasks: [],
    tasksByJobSeq: new Map(),
    publicMsgBySeq: new Map(),
    openQuestions: [],
    openApprovals: [],
    archByUnit: new Map(),
    verifyByCommit: new Map(),
    explicitLinks: [],
    activeDeliveriesByRoot: new Set(),
    stalledUnitSeqs: new Set()
  };
  if (!db || !room) return empty;

  const roomCols = tableColumns(db, 'rooms');
  const roomRow = hasTable(db, 'rooms')
    ? db.prepare(`SELECT id, name${roomCols.has('project_horizon') ? ', project_horizon' : ''} FROM rooms WHERE id=?`).get(room)
    : null;
  const horizon = roomRow?.project_horizon === 'short' ? 'short' : 'long';

  const membersById = new Map();
  if (hasTable(db, 'members')) {
    for (const m of db.prepare('SELECT id, name FROM members WHERE room=?').all(room)) {
      membersById.set(m.id, m.name);
    }
  }

  const units = [];
  const unitsBySeq = new Map();
  if (hasTable(db, 'work_units')) {
    const rows = db.prepare('SELECT seq, room, kind, checklist, closing, closed_at, created, review FROM work_units WHERE room=? ORDER BY seq DESC LIMIT 200').all(room);
    for (const r of rows) {
      let checklist = [];
      try { checklist = JSON.parse(r.checklist || '[]'); if (!Array.isArray(checklist)) checklist = []; } catch { checklist = []; }
      let review = null;
      try { review = r.review ? JSON.parse(r.review) : null; } catch { review = null; }
      const u = { ...r, checklist, review };
      units.push(u);
      unitsBySeq.set(u.seq, u);
    }
  }

  const tasks = [];
  const tasksByJobSeq = new Map();
  if (hasTable(db, 'handoff_tasks')) {
    const tCols = tableColumns(db, 'handoff_tasks');
    const sel = ['id', 'title', 'status', 'owner', 'verifier', 'files', 'updated',
      tCols.has('done_when') ? 'done_when' : "'' AS done_when",
      tCols.has('job_seq') ? 'job_seq' : 'NULL AS job_seq',
      tCols.has('next') ? 'next' : "'' AS next"].join(', ');
    for (const t of db.prepare(`SELECT ${sel} FROM handoff_tasks WHERE room=? ORDER BY id DESC LIMIT 200`).all(room)) {
      t.ownerName = t.owner ? (membersById.get(t.owner) || t.owner) : null;
      t.verifierName = t.verifier ? (membersById.get(t.verifier) || t.verifier) : null;
      tasks.push(t);
      if (t.job_seq) {
        if (!tasksByJobSeq.has(t.job_seq)) tasksByJobSeq.set(t.job_seq, []);
        tasksByJobSeq.get(t.job_seq).push(t);
      }
    }
  }

  // Only load public, non-retracted messages in THIS room for the referenced unit seqs (no full table scan!).
  // Question-card answers that opened a work unit (e.g. #8196) store the asking agent in recipient, so allow them
  // ONLY for rows that already exist in room work_units; never expose private DMs or other rooms.
  const publicMsgBySeq = new Map();
  const msgCols = tableColumns(db, 'messages');
  const neededSeqs = uniqueSorted(units.map(u => u.seq), true);
  if (hasTable(db, 'messages') && neededSeqs.length) {
    const placeholders = neededSeqs.map(() => '?').join(',');
    const wherePriv = msgCols.has('recipient') ? " AND (recipient IS NULL OR body LIKE '[질문에 대한 답변]%')" : '';
    const whereRet = msgCols.has('retracted') ? ' AND retracted = 0' : '';
    const rows = db.prepare(`SELECT seq, author, body, created FROM messages WHERE room=? AND seq IN (${placeholders})${wherePriv}${whereRet}`).all(room, ...neededSeqs);
    for (const r of rows) publicMsgBySeq.set(r.seq, r);
  }

  const openQuestions = hasTable(db, 'agent_questions')
    ? db.prepare('SELECT id, member, question, created FROM agent_questions WHERE room=? AND answered IS NULL').all(room)
    : [];

  const archByUnit = new Map();
  if (hasTable(db, 'arch_notes')) {
    for (const a of db.prepare('SELECT unit, area, title, files, doc FROM arch_notes WHERE room=?').all(room)) {
      if (!archByUnit.has(a.unit)) archByUnit.set(a.unit, []);
      archByUnit.get(a.unit).push(a);
    }
  }

  const verifyByCommit = new Map();
  if (hasTable(db, 'verification_cache')) {
    for (const v of db.prepare('SELECT commit_sha, test_cmd, test_file, exit_code, pass_marker, at FROM verification_cache WHERE room=? ORDER BY id DESC LIMIT 100').all(room)) {
      if (v.exit_code !== 0 || !v.pass_marker || !v.commit_sha) continue;
      const k = String(v.commit_sha).slice(0, 7);
      if (!verifyByCommit.has(k)) verifyByCommit.set(k, []);
      verifyByCommit.get(k).push(v);
    }
  }

  const explicitLinks = hasTable(db, 'project_links')
    ? db.prepare('SELECT source_type, source_id, target_type, target_id, relation, confidence, evidence FROM project_links WHERE room=?').all(room)
    : [];

  // Active deliveries & stalled detection (scoped strictly to room's open work_units)
  const activeDeliveriesByRoot = new Set();
  const stalledUnitSeqs = new Set();
  const openUnits = units.filter(u => !u.closed_at);
  if (openUnits.length && hasTable(db, 'deliveries') && hasTable(db, 'messages')) {
    const openSeqs = openUnits.map(u => u.seq);
    const ph = openSeqs.map(() => '?').join(',');
    const dRows = db.prepare(`SELECT DISTINCT COALESCE(m.relay_root, m.seq) AS root
      FROM deliveries d JOIN messages m ON m.seq = d.seq
      WHERE m.room=? AND COALESCE(m.relay_root, m.seq) IN (${ph})
        AND d.state IN ('queued','working','submitting','accepted','uncertain','coordination_speaking','ranking')`).all(room, ...openSeqs);
    for (const r of dRows) activeDeliveriesByRoot.add(r.root);
    const now = Date.now();
    for (const u of openUnits) {
      const hasOpenItem = u.checklist.some(i => i.state === 'open');
      const hasOpenTask = (tasksByJobSeq.get(u.seq) || []).some(t => t.status !== 'done' && t.status !== 'cancelled' && t.status !== 'declined');
      const ageMs = now - Date.parse(u.created || 0);
      if (hasOpenItem && !hasOpenTask && !activeDeliveriesByRoot.has(u.seq) && ageMs > 15 * 60 * 1000) {
        stalledUnitSeqs.add(u.seq);
      }
    }
  }

  return {
    horizon,
    membersById,
    units,
    unitsBySeq,
    tasks,
    tasksByJobSeq,
    publicMsgBySeq,
    openQuestions,
    archByUnit,
    verifyByCommit,
    explicitLinks,
    activeDeliveriesByRoot,
    stalledUnitSeqs
  };
}

function filterPublicRoomSeqs(db, room, seqs, publicMsgBySeq) {
  const unique = uniqueSorted(seqs, true);
  if (!db || !room || !unique.length || !hasTable(db, 'messages')) return [];
  const missing = unique.filter(s => !publicMsgBySeq.has(s));
  if (missing.length) {
    const msgCols = tableColumns(db, 'messages');
    const wherePriv = msgCols.has('recipient') ? ' AND recipient IS NULL' : '';
    const whereRet = msgCols.has('retracted') ? ' AND retracted = 0' : '';
    const ph = missing.map(() => '?').join(',');
    const rows = db.prepare(`SELECT seq, author, body, created FROM messages WHERE room=? AND seq IN (${ph})${wherePriv}${whereRet}`).all(room, ...missing);
    for (const r of rows) publicMsgBySeq.set(r.seq, r);
  }
  return unique.filter(s => publicMsgBySeq.has(s));
}

function resolveStateFromEvidence({
  commits,
  gitIndex,
  repoRoot,
  installedVersion,
  linkedUnits,
  linkedChecklistItems,
  linkedTasks,
  deferredNote,
  confidence,
  planItem
}) {
  const normInstalled = normalizeVersion(installedVersion);
  const devVersion = gitIndex?.devVersion || null;

  // Resolve release versions for every linked commit
  const commitVersions = [];
  let hasAheadCommit = false;
  let hasInstalledCommit = false;
  for (const sha of commits) {
    const cObj = gitIndex?.byShort?.get(sha);
    const v = resolveCommitVersion(gitIndex, repoRoot, sha);
    if (v) {
      commitVersions.push(v);
      if (normInstalled) {
        const cmp = compareSemver(v, normInstalled);
        if (cmp !== null && cmp > 0) {
          if (!cObj?.isChangelogFix) hasAheadCommit = true;
        } else if (cmp !== null && cmp <= 0) hasInstalledCommit = true;
      }
    } else if (gitIndex?.ok && !cObj?.isChangelogFix) {
      hasAheadCommit = true;
    }
  }
  commitVersions.sort((a, b) => (compareSemver(a, b) ?? 0));
  const firstVersion = commitVersions[0] || null;
  const latestVersion = commitVersions[commitVersions.length - 1] || null;

  const needsUser = [];
  const openTasks = linkedTasks.filter(t => t.status === 'open' || t.status === 'verifying');
  const openUnits = linkedUnits.filter(u => !u.closed_at);
  const closedUnits = linkedUnits.filter(u => Boolean(u.closed_at));

  // Check for review issues (no_verdict / rejected).
  // For a plan item, never propagate an umbrella/multi-plan unit's review warning onto unrelated plans;
  // multi-plan units report their own review issue once on their dedicated unit-<seq> row.
  let hasReviewIssue = false;
  for (const u of linkedUnits) {
    if (planItem) {
      const isUmbrella = u.seq === 8048 || u.checklist.some(isMultiTopicChecklistItem);
      if (isUmbrella) continue;
    }
    const st = u.review?.state;
    if (st === 'no_verdict') {
      hasReviewIssue = true;
      needsUser.push(`#${u.seq} 교차 검토 판정 없음 (${u.review.reviewerName || '검토자'})`);
    } else if (st === 'rejected' || st === 'rejected_final') {
      hasReviewIssue = true;
      needsUser.push(`#${u.seq} 교차 검토 반려 (${u.review.round || 1}회차)`);
    }
  }

  // Check unverified signals strictly from checklist items belonging to THIS plan/unit.
  // For multi-topic checklist items (e.g. #8048 item 7 or #8072 stage-6 item), only flag the specific plan
  // whose domain actually matches the unverified hardware/device note (remote/phone/multi-PC/UI).
  let itemUnverified = false;
  for (const ci of linkedChecklistItems) {
    if (ci.state === 'unverified' || UNVERIFIED_HINT_RE.test(ci.evidence || '')) {
      const multiTopic = isMultiTopicChecklistItem(ci);
      if (!planItem || !multiTopic) {
        itemUnverified = true;
        needsUser.push('미검증 항목 포함 (실기기 또는 실환경 미확인)');
      } else {
        const ev = String(ci.evidence || '');
        const title = planItem.title || '';
        const isDevicePlan = /원격|휴대폰|장애|다중\s*PC|화면\s*정리|질문·승인/.test(title);
        const mentionsUnverifiedDevice = /실물\s*휴대폰|두\s*번째\s*PC|실제\s*기기\s*부재|확인\s*못\s*함/.test(ev);
        if (isDevicePlan && mentionsUnverifiedDevice) {
          itemUnverified = true;
          needsUser.push('실물 기기 부재로 미확인');
        }
      }
    }
  }

  // Determine if open units still have non-deploy open work
  const hasActiveImplWork = openTasks.length > 0 || openUnits.some(u => {
    const openIts = u.checklist.filter(i => i.state === 'open');
    if (!openIts.length) return false;
    // For a specific plan linked to a multi-item umbrella unit (e.g. #8155), if every checklist item matched to this
    // plan is already done and the only open items left on the unit are deploy/integration items, don't mark it in_progress.
    if ((hasAheadCommit || hasInstalledCommit) && openIts.every(i => DEPLOY_ONLY_ITEM_RE.test(i.text))) return false;
    if (planItem && linkedChecklistItems.length > 0 && linkedChecklistItems.every(i => i.state !== 'open')) return false;
    return true;
  });

  let state = 'not_started';
  if (confidence === 'unknown' && !commits.length && !linkedUnits.length && !linkedTasks.length) {
    state = 'not_started';
  } else if (hasActiveImplWork) {
    state = 'in_progress';
  } else if (hasAheadCommit) {
    state = 'pending_deploy';
  } else if (itemUnverified) {
    state = 'unverified';
  } else if (confidence === 'estimated' && !hasInstalledCommit) {
    // Never mark estimated-only items as done without concrete installed commit evidence
    state = 'unverified';
    needsUser.push('추정 연결 (확정 근거 부족)');
  } else if (hasInstalledCommit || (closedUnits.length > 0 && commits.length > 0 && !normInstalled)) {
    state = 'done';
  } else if (closedUnits.length > 0 && linkedChecklistItems.some(i => i.state === 'done' && i.evidence)) {
    state = 'done';
  } else if (openUnits.length > 0) {
    state = 'in_progress';
  } else if (deferredNote) {
    state = 'not_started';
  } else {
    state = 'unverified';
  }

  return {
    state,
    firstVersion,
    devVersion: hasAheadCommit ? (latestVersion || devVersion) : null,
    needsUser: uniqueSorted(needsUser),
    hasReviewIssue
  };
}

function buildProjectStatus({ db, repoRoot, room, installedVersion = null, filter = 'all', itemId = null } = {}) {
  const effectiveFilter = VALID_FILTERS.has(filter) ? filter : 'all';
  const gitIndex = loadGitIndex(repoRoot);
  const ctx = loadRoomDbContext(db, room);
  const normInstalled = normalizeVersion(installedVersion) || null;
  const devVersion = gitIndex.devVersion || null;

  // Load project docs (cached by mtime + size)
  const prioritiesPath = repoRoot ? path.join(repoRoot, 'docs', 'improvement-priorities.md') : null;
  const repoDecPath = repoRoot ? path.join(repoRoot, 'docs', 'architecture', '08-decisions.md') : null;
  const parentDecPath = repoRoot ? path.join(path.dirname(path.resolve(repoRoot)), 'docs', 'architecture', '08-decisions.md') : null;
  const changelogPath = repoRoot ? path.join(repoRoot, 'CHANGELOG.md') : null;

  const planSpecs = readCachedFile(prioritiesPath, parsePrioritiesDoc) || [];
  const repoDecisions = readCachedFile(repoDecPath, parseDecisionsDoc) || [];
  const parentDecisions = (parentDecPath && path.resolve(parentDecPath) !== path.resolve(repoDecPath || ''))
    ? (readCachedFile(parentDecPath, parseDecisionsDoc) || [])
    : [];
  // Merge decisions deduplicated by title (repo first, then parent)
  const decisions = [];
  const seenDecTitles = new Set();
  for (const d of [...repoDecisions, ...parentDecisions]) {
    if (seenDecTitles.has(d.title)) continue;
    seenDecTitles.add(d.title);
    decisions.push(d);
  }
  const changelog = readCachedFile(changelogPath, parseChangelogDoc) || [];

  // Index explicit project_links by source_id
  const explicitByPlan = new Map();
  for (const l of ctx.explicitLinks) {
    if (l.source_type === 'plan') {
      if (!explicitByPlan.has(l.source_id)) explicitByPlan.set(l.source_id, []);
      explicitByPlan.get(l.source_id).push(l);
    }
  }

  // Pre-index checklist items across all room work_units by explicit plan rank refs (e.g. #8048 "(1·2·8)")
  const unitChecklistByRank = new Map(); // rank -> [{ unit, item }]
  for (const u of ctx.units) {
    for (const item of u.checklist) {
      const ranks = extractPlanRankRefs(item.text);
      for (const r of ranks) {
        if (!unitChecklistByRank.has(r)) unitChecklistByRank.set(r, []);
        unitChecklistByRank.get(r).push({ unit: u, item });
      }
    }
  }

  const allItems = [];
  const linkedUnitSeqsGlobal = new Set();
  const linkedDecisionTitlesGlobal = new Set();

  // Determine baseline seq of the plan document (e.g. "요청 #7956") so historical incident seqs in "내용과 이유"
  // are preserved as background request references without falsely pulling old pre-plan units into active status.
  const planHeaderSeq = (() => {
    try {
      const raw = prioritiesPath && fs.existsSync(prioritiesPath) ? fs.readFileSync(prioritiesPath, 'utf8').slice(0, 600) : '';
      const m = raw.match(/요청\s*#(\d{3,6})/);
      return m ? Number(m[1]) : 0;
    } catch { return 0; }
  })();

  // Pre-compute feature-specific files unique to a single plan (exclude files shared by multiple plans like meeting-participants-test.cjs)
  const filePlanFreq = new Map();
  for (const p of planSpecs) {
    const stems = new Set((p.testRefs || []).flatMap(f => [f.toLowerCase(), f.toLowerCase().replace(/-test\.(?:cjs|mjs)$/, '.cjs')]));
    for (const s of stems) {
      if (!SHARED_GENERIC_FILES.has(s)) filePlanFreq.set(s, (filePlanFreq.get(s) || 0) + 1);
    }
  }

  // 1. Build items for each plan in docs/improvement-priorities.md (long-term rooms or when plan docs exist)
  if (ctx.horizon !== 'short' && planSpecs.length) {
    for (const plan of planSpecs) {
      const planTitleTokens = tokenize(plan.title);
      const planExpandedTokens = expandPlanTokens(plan);
      const uniquePlanFiles = new Set(
        (plan.testRefs || []).flatMap(f => [f.toLowerCase(), f.toLowerCase().replace(/-test\.(?:cjs|mjs)$/, '.cjs')])
          .filter(s => !SHARED_GENERIC_FILES.has(s) && filePlanFreq.get(s) === 1)
      );
      const explicitUnits = new Map(); // seq -> unit
      const matchedChecklist = [];
      const commits = [];            // ONLY directly linked commits (used for firstVersion & state)
      const estimatedCommits = [];   // Unit-shared commits kept separate (excluded from firstVersion & state)
      const tests = [...plan.testRefs];
      const docs = [...plan.docRefs];
      const requests = [...plan.seqRefs];
      const decisionTitles = [];
      const tasks = [];
      const owners = [];
      const fallbackOwners = [];
      const reviewers = [];
      let confidence = 'unknown';
      let deferredNote = null;

      // 1a. Explicit project_links rows
      for (const l of (explicitByPlan.get(plan.id) || [])) {
        confidence = 'linked';
        if (l.target_type === 'unit') {
          const u = ctx.unitsBySeq.get(Number(l.target_id));
          if (u) explicitUnits.set(u.seq, u);
        } else if (l.target_type === 'commit') {
          commits.push(...extractCommitShas(l.target_id, gitIndex));
        } else if (l.target_type === 'decision') {
          decisionTitles.push(l.target_id);
        } else if (l.target_type === 'doc') {
          docs.push(l.target_id);
        }
      }

      // 1b. Direct checklist rank references (e.g., #8048 items ending in (2·11), (1·2·8), (4·9·12·13·15·16·17))
      const rankHits = unitChecklistByRank.get(plan.rank) || [];
      for (const { unit, item } of rankHits) {
        confidence = 'linked';
        explicitUnits.set(unit.seq, unit);
        matchedChecklist.push(item);
        const evCommits = extractCommitShas(item.evidence, gitIndex);
        const multiRanks = extractPlanRankRefs(item.text);
        if (multiRanks.length >= 4 || evCommits.length > 2) {
          for (const sha of evCommits) {
            if (isDirectCommitForPlan(sha, plan, planTitleTokens, planExpandedTokens, item.evidence, gitIndex, uniquePlanFiles, 1)) {
              commits.push(sha);
            } else {
              estimatedCommits.push(sha);
            }
          }
        } else {
          commits.push(...evCommits);
        }
        tests.push(...extractTestFiles(item.evidence));
        docs.push(...extractDocRefs(item.evidence));
        if (item.owner && ctx.membersById.has(item.owner)) owners.push(ctx.membersById.get(item.owner));
        if (item.by && ctx.membersById.has(item.by)) fallbackOwners.push(ctx.membersById.get(item.by));
      }

      // 1c. Match newer post-plan room work_units (e.g. #8155, #8199, #8196) via plan-specific checklist items or direct commit match.
      // Never spill unrelated commits or unverified flags from an umbrella unit (#8000, #8072) onto this plan!
      for (const u of ctx.units) {
        if (explicitUnits.has(u.seq)) continue;
        if (planHeaderSeq && u.seq <= planHeaderSeq) continue;
        const msg = ctx.publicMsgBySeq.get(u.seq);
        if (!msg) continue;
        const bodyClean = String(msg.body || '').replace(/\s+/g, ' ').trim();
        if (u.checklist.length && u.checklist.every(it => META_CHECKLIST_RE.test(String(it.text || '').trim()))) continue;
        const implItems = u.checklist.filter(it => !META_CHECKLIST_RE.test(String(it.text || '').trim()));
        const matchingItems = implItems.filter(it => overlapScore(planTitleTokens, tokenize(it.text)) >= 2);
        const bodyHit = bodyClean.length >= 16 && overlapScore(planTitleTokens, tokenize(bodyClean)) >= 2;

        // Also check if any commit explicitly tagged with #u.seq directly matches this plan (e.g. #8199 97b78de -> p4)
        const directUnitCommits = (gitIndex.commitsBySeq.get(u.seq) || [])
          .filter(c => isDirectCommitForPlan(c.short, plan, planTitleTokens, planExpandedTokens, '', gitIndex, uniquePlanFiles))
          .map(c => c.short);
        // Check commits inside implItems evidence ONLY when that commit directly matches this plan via unique file or strong subject overlap (>= 2 Korean/English tokens)
        const directEvCommits = [];
        for (const it of implItems) {
          for (const sha of extractCommitShas(it.evidence, gitIndex)) {
            const c = gitIndex.byShort.get(sha);
            if (!c) continue;
            const fileHit = Array.isArray(c.files) && c.files.some(f => uniquePlanFiles.has(path.basename(f).toLowerCase()));
            const subjStrong = overlapScore(planTitleTokens, tokenize(c.subject)) >= 2;
            if (fileHit || subjStrong) {
              directEvCommits.push({ sha, item: it });
            }
          }
        }

        if (!matchingItems.length && !bodyHit && !directUnitCommits.length && !directEvCommits.length) continue;

        let addedDirectCommit = false;
        for (const sha of directUnitCommits) {
          commits.push(sha);
          addedDirectCommit = true;
        }
        for (const { sha, item } of directEvCommits) {
          commits.push(sha);
          if (!matchedChecklist.includes(item)) matchedChecklist.push(item);
          addedDirectCommit = true;
        }
        for (const it of matchingItems) {
          const evCommits = extractCommitShas(it.evidence, gitIndex);
          const multiTopic = isMultiTopicChecklistItem(it);
          let itemMatchedAnyCommit = false;
          for (const sha of evCommits) {
            if (isDirectCommitForPlan(sha, plan, planTitleTokens, planExpandedTokens, it.evidence, gitIndex, uniquePlanFiles)) {
              commits.push(sha);
              addedDirectCommit = true;
              itemMatchedAnyCommit = true;
            } else {
              estimatedCommits.push(sha);
            }
          }
          if (!multiTopic && (itemMatchedAnyCommit || !evCommits.length)) {
            if (!matchedChecklist.includes(it)) matchedChecklist.push(it);
            if (itemMatchedAnyCommit) tests.push(...extractTestFiles(it.evidence));
          } else if (multiTopic && itemMatchedAnyCommit && !matchedChecklist.includes(it)) {
            matchedChecklist.push(it);
          }
        }

        // Only link this unit if it actually contributed direct commits or non-multi-topic matching checklist items
        if (addedDirectCommit || matchingItems.some(it => !isMultiTopicChecklistItem(it)) || bodyHit) {
          explicitUnits.set(u.seq, u);
          if (addedDirectCommit) confidence = 'linked';
          else if (confidence === 'unknown') confidence = 'estimated';
        }
      }

      // 1d. Pull handoff_tasks & arch_notes for linked units (scoped strictly to tasks matching this plan)
      for (const u of explicitUnits.values()) {
        linkedUnitSeqsGlobal.add(u.seq);
        requests.push(u.seq);
        if (u.review?.reviewerName) reviewers.push(u.review.reviewerName);
        if (u.review?.author && ctx.membersById.has(u.review.author)) owners.push(ctx.membersById.get(u.review.author));
        for (const t of (ctx.tasksByJobSeq.get(u.seq) || [])) {
          if (overlapScore(planTitleTokens, tokenize(t.title + ' ' + t.files)) >= 2) {
            tasks.push(t);
            if (t.ownerName) owners.push(t.ownerName);
            if (t.verifierName) reviewers.push(t.verifierName);
            for (const c of (gitIndex.commitsBySeq.get(t.id) || [])) commits.push(c.short);
          }
        }
        for (const a of (ctx.archByUnit.get(u.seq) || [])) {
          if (a.doc && overlapScore(planTitleTokens, tokenize(a.title + ' ' + (a.area || ''))) >= 1) docs.push(a.doc);
        }
      }

      // Also match recent handoff_tasks directly (e.g. #141 [[REVIEW:]] -> p8 교차 검토)
      for (const t of ctx.tasks) {
        if (planHeaderSeq && t.job_seq && t.job_seq < planHeaderSeq && t.id < 140) continue;
        if (overlapScore(planTitleTokens, tokenize(t.title)) >= 2) {
          if (!tasks.some(x => x.id === t.id)) tasks.push(t);
          if (t.ownerName) owners.push(t.ownerName);
          if (t.verifierName) reviewers.push(t.verifierName);
          for (const c of (gitIndex.commitsBySeq.get(t.id) || [])) {
            commits.push(c.short);
            confidence = 'linked';
          }
        }
      }

      // 1e. Match decisions in 08-decisions.md (require title keyword overlap >= 2 so umbrella units don't cross-link unrelated decisions)
      for (const d of decisions) {
        const kwMatch = overlapScore(planTitleTokens, tokenize(d.title)) >= 2 || overlapScore(planTitleTokens, d.tokens) >= 3;
        if (kwMatch) {
          decisionTitles.push(d.title);
          linkedDecisionTitlesGlobal.add(d.title);
          if (d.kind === 'deferred' && overlapScore(planTitleTokens, tokenize(d.title)) >= 2) {
            deferredNote = d.title;
          }
          if (confidence === 'unknown') confidence = 'estimated';
        }
      }

      // 1f. Match verification_cache entries by commit SHA
      const cleanCommits = uniqueSorted(commits);
      const cleanEstCommits = uniqueSorted(estimatedCommits).filter(sha => !cleanCommits.includes(sha));
      for (const sha of cleanCommits) {
        for (const v of (ctx.verifyByCommit.get(sha) || [])) {
          if (v.test_file) tests.push(v.test_file);
          else tests.push(...extractTestFiles(v.test_cmd));
        }
      }

      const validRequests = filterPublicRoomSeqs(db, room, requests, ctx.publicMsgBySeq);
      const linkedUnitsArr = [...explicitUnits.values()];
      const resolved = resolveStateFromEvidence({
        commits: cleanCommits,
        gitIndex,
        repoRoot,
        installedVersion: normInstalled,
        linkedUnits: linkedUnitsArr,
        linkedChecklistItems: matchedChecklist,
        linkedTasks: tasks,
        deferredNote,
        confidence,
        planItem: plan
      });

      const stalled = linkedUnitsArr.some(u => ctx.stalledUnitSeqs.has(u.seq));
      const cleanOwners = uniqueSorted(owners.length ? owners : fallbackOwners);
      const cleanReviewers = uniqueSorted(reviewers);

      allItems.push({
        id: plan.id,
        title: plan.title,
        state: resolved.state,
        confidence,
        owner: cleanOwners[0] || null,
        owners: cleanOwners,
        reviewers: cleanReviewers,
        firstVersion: resolved.firstVersion,
        devVersion: resolved.devVersion,
        purpose: plan.purpose,
        needsUser: resolved.needsUser,
        stalled,
        sources: {
          plan: plan.planSource,
          requests: validRequests,
          decisions: uniqueSorted(decisionTitles),
          units: uniqueSorted(linkedUnitsArr.map(u => u.seq), true),
          tasks: uniqueSorted(tasks.map(t => t.id), true),
          commits: cleanCommits,
          ...(cleanEstCommits.length ? { estimatedCommits: cleanEstCommits } : {}),
          tests: uniqueSorted(tests),
          docs: uniqueSorted(docs)
        }
      });
    }
  }

  // 2. Include additional feature/project work_units (excluding ancient stale units > 3 days old in long-term rooms
  //    which belong to #144 stale-unit cleanup, and excluding pure Q&A units with no commits/tasks/decisions).
  const minRecentSeq = planHeaderSeq || 0;
  const additionalUnits = ctx.units.filter(u => {
    if (ctx.horizon === 'short') return !u.closed_at || u.checklist.length >= 2;
    if (u.seq === 8048) return false; // already expanded into #p1..#p17
    if (minRecentSeq && u.seq <= minRecentSeq) return false; // ancient pre-plan units belong to #144 status_board stale list
    if (!u.closed_at) return true;
    if (u.review?.state === 'no_verdict' || u.review?.state === 'rejected' || u.review?.state === 'rejected_final') return true;
    // Skip pure read-only Q&A/report units (e.g. "진행상황 말해줘") from feature ledger
    if (u.checklist.length && u.checklist.every(i => /^(?:조사|답변|보고|질문)\s*[:：]/.test(String(i.text || '').trim()))) return false;
    const msgBody = String(ctx.publicMsgBySeq.get(u.seq)?.body || '').trim();
    if (msgBody.length < 18 && u.checklist.length <= 2 && !(gitIndex.commitsBySeq.get(u.seq) || []).length) return false;
    const hasCommits = extractCommitShas(u.closing, gitIndex).length > 0
      || u.checklist.some(i => extractCommitShas(i.evidence, gitIndex).length > 0)
      || (gitIndex.commitsBySeq.get(u.seq) || []).length > 0;
    const hasTasks = (ctx.tasksByJobSeq.get(u.seq) || []).length > 0;
    return hasCommits || hasTasks;
  });

  for (const u of additionalUnits) {
    const msg = ctx.publicMsgBySeq.get(u.seq);
    if (!msg) continue; // strict room & public isolation
    const commits = [
      ...extractCommitShas(u.closing, gitIndex),
      ...u.checklist.flatMap(i => extractCommitShas(i.evidence, gitIndex)),
      ...(gitIndex.commitsBySeq.get(u.seq) || []).map(c => c.short)
    ];
    const tasks = ctx.tasksByJobSeq.get(u.seq) || [];
    for (const t of tasks) {
      for (const c of (gitIndex.commitsBySeq.get(t.id) || [])) commits.push(c.short);
    }
    const cleanCommits = uniqueSorted(commits);
    const tests = uniqueSorted([
      ...extractTestFiles(u.closing),
      ...u.checklist.flatMap(i => extractTestFiles(i.evidence)),
      ...cleanCommits.flatMap(sha => (ctx.verifyByCommit.get(sha) || []).flatMap(v => v.test_file ? [v.test_file] : extractTestFiles(v.test_cmd)))
    ]);
    const docs = uniqueSorted([
      ...extractDocRefs(u.closing),
      ...u.checklist.flatMap(i => extractDocRefs(i.evidence)),
      ...(ctx.archByUnit.get(u.seq) || []).map(a => a.doc).filter(Boolean)
    ]);
    const matchedDecs = decisions.filter(d => d.seqs.includes(u.seq)).map(d => d.title);
    for (const dt of matchedDecs) linkedDecisionTitlesGlobal.add(dt);

    const owners = uniqueSorted([
      ...u.checklist.map(i => ctx.membersById.get(i.owner) || ctx.membersById.get(i.by)).filter(Boolean),
      ...tasks.map(t => t.ownerName).filter(Boolean),
      u.review?.author ? ctx.membersById.get(u.review.author) : null
    ]);
    const reviewers = uniqueSorted([
      u.review?.reviewerName,
      ...tasks.map(t => t.verifierName).filter(Boolean)
    ]);

    const rawFirst = String(msg.body || '').replace(/^\[질문에 대한 답변\]\s*(?:질문:\s*)?/i, '').replace(/\s+/g, ' ').trim();
    const firstLine = rawFirst;
    const title = matchedDecs[0] || (firstLine.length > 64 ? firstLine.slice(0, 64) + '…' : firstLine) || `요청 #${u.seq}`;
    const confidence = (cleanCommits.length || u.checklist.length || tasks.length) ? 'linked' : 'unknown';

    const resolved = resolveStateFromEvidence({
      commits: cleanCommits,
      gitIndex,
      repoRoot,
      installedVersion: normInstalled,
      linkedUnits: [u],
      linkedChecklistItems: u.checklist,
      linkedTasks: tasks,
      deferredNote: null,
      confidence,
      planItem: null
    });

    allItems.push({
      id: `unit-${u.seq}`,
      title: `#${u.seq} ${title}`,
      state: resolved.state,
      confidence,
      owner: owners[0] || null,
      owners,
      reviewers,
      firstVersion: resolved.firstVersion,
      devVersion: resolved.devVersion,
      purpose: firstLine.slice(0, 180),
      needsUser: resolved.needsUser,
      stalled: ctx.stalledUnitSeqs.has(u.seq),
      sources: {
        plan: null,
        requests: [u.seq],
        decisions: uniqueSorted(matchedDecs),
        units: [u.seq],
        tasks: uniqueSorted(tasks.map(t => t.id), true),
        commits: cleanCommits,
        tests,
        docs
      }
    });
  }

  // 3. Include unlinked planned items (## 예정) and recent post-plan direction items from 08-decisions.md (long-term rooms only)
  if (ctx.horizon !== 'short') {
    let decIdx = 0;
    for (const d of decisions) {
      if (d.kind !== 'planned' && d.kind !== 'direction') continue;
      if (linkedDecisionTitlesGlobal.has(d.title)) continue;
      const validSeqs = filterPublicRoomSeqs(db, room, d.seqs, ctx.publicMsgBySeq);
      // Skip historical general direction principles from before the current plan baseline unless still in '예정'
      if (d.kind === 'direction' && (!validSeqs.length || (planHeaderSeq && Math.max(...validSeqs) <= planHeaderSeq))) continue;
      if (validSeqs.some(s => allItems.some(it => it.sources.units.includes(s)))) continue;
      decIdx++;
      const commits = uniqueSorted(d.commits.filter(sha => gitIndex.byShort.has(sha)));
      const linkedUnits = validSeqs.map(s => ctx.unitsBySeq.get(s)).filter(Boolean);
      const confidence = (commits.length || linkedUnits.length) ? 'linked' : 'unknown';
      const resolved = resolveStateFromEvidence({
        commits,
        gitIndex,
        repoRoot,
        installedVersion: normInstalled,
        linkedUnits,
        linkedChecklistItems: linkedUnits.flatMap(u => u.checklist),
        linkedTasks: linkedUnits.flatMap(u => ctx.tasksByJobSeq.get(u.seq) || []),
        deferredNote: null,
        confidence,
        planItem: null
      });
      allItems.push({
        id: `dec-${decIdx}`,
        title: d.title,
        state: resolved.state,
        confidence,
        owner: null,
        owners: [],
        reviewers: [],
        firstVersion: resolved.firstVersion,
        devVersion: resolved.devVersion,
        purpose: d.detail.slice(0, 180),
        needsUser: resolved.needsUser,
        stalled: false,
        sources: {
          plan: { doc: d.doc, anchor: d.section },
          requests: validSeqs,
          decisions: [d.title],
          units: uniqueSorted(linkedUnits.map(u => u.seq), true),
          tasks: [],
          commits,
          tests: extractTestFiles(d.detail),
          docs: [d.doc]
        }
      });
    }
  }

  // Compute overall summary across all items before filter/itemId narrowing.
  // Deduplicate user-actionable items so one shared review/unverified issue is never counted multiple times.
  const distinctUserActions = new Set();
  for (const q of ctx.openQuestions) distinctUserActions.add('question:' + q.id);
  for (const it of allItems) {
    if (it.needsUser.length) {
      for (const note of it.needsUser) {
        const revSeq = note.match(/^#(\d+)\s+교차\s*검토/);
        if (revSeq) distinctUserActions.add('review:' + revSeq[1]);
        else distinctUserActions.add('item:' + it.id);
      }
    } else if (it.state === 'unverified') {
      distinctUserActions.add('item:' + it.id);
    }
  }
  const summary = {
    plans: allItems.length,
    done: allItems.filter(i => i.state === 'done').length,
    inProgress: allItems.filter(i => i.state === 'in_progress').length,
    pendingDeploy: allItems.filter(i => i.state === 'pending_deploy').length,
    remaining: allItems.filter(i => i.state !== 'done').length,
    needsUser: distinctUserActions.size,
    stalled: allItems.filter(i => i.stalled).length,
    unverified: allItems.filter(i => i.state === 'unverified').length,
    installedVersion: normInstalled,
    devVersion,
    horizon: ctx.horizon
  };

  // Apply filter
  let filtered = allItems;
  if (effectiveFilter === 'in_progress') filtered = allItems.filter(i => i.state === 'in_progress');
  else if (effectiveFilter === 'pending_deploy') filtered = allItems.filter(i => i.state === 'pending_deploy');
  else if (effectiveFilter === 'needs_user') filtered = allItems.filter(i => i.needsUser.length > 0 || i.state === 'unverified');
  else if (effectiveFilter === 'done') filtered = allItems.filter(i => i.state === 'done');
  else if (effectiveFilter === 'remaining') filtered = allItems.filter(i => i.state !== 'done');

  // Optional itemId lookup + rich detail object
  let detail = null;
  if (itemId != null && String(itemId).trim()) {
    const q = String(itemId).trim().toLowerCase();
    const matched = allItems.find(i =>
      i.id.toLowerCase() === q
      || i.id.toLowerCase() === 'p' + q
      || i.id.toLowerCase() === 'unit-' + q.replace(/^#/, '')
      || i.title.toLowerCase().includes(q)
    );
    if (matched) {
      filtered = [matched];
      const commitDetails = matched.sources.commits.map(sha => {
        const c = gitIndex.byShort.get(sha);
        return {
          sha,
          subject: c?.subject || '',
          date: c?.date || null,
          version: resolveCommitVersion(gitIndex, repoRoot, sha)
        };
      });
      const unitDetails = matched.sources.units.map(seq => {
        const u = ctx.unitsBySeq.get(seq);
        if (!u) return null;
        return {
          seq,
          closed: Boolean(u.closed_at),
          closedAt: u.closed_at,
          reviewState: u.review?.state || null,
          reviewer: u.review?.reviewerName || null,
          checklist: u.checklist.map((c, idx) => ({ n: idx + 1, state: c.state, text: c.text, evidence: c.evidence || null, reason: c.reason || null })),
          closing: u.closing || null
        };
      }).filter(Boolean);
      const decisionDetails = matched.sources.decisions.map(title => {
        const d = decisions.find(x => x.title === title);
        return d ? { title: d.title, section: d.section, detail: d.detail, doc: d.doc } : { title };
      });
      detail = {
        ...matched,
        commits: commitDetails,
        units: unitDetails,
        decisions: decisionDetails,
        changelogVersions: changelog
          .filter(v => matched.firstVersion && v.version === matched.firstVersion)
          .map(v => ({ version: v.version, bullets: v.bullets.slice(0, 6) }))
      };
    } else {
      filtered = [];
    }
  }

  return {
    summary,
    items: filtered,
    ...(detail ? { detail } : {})
  };
}

function formatCompactProjectStatus(result, { maxItems = 20 } = {}) {
  if (!result?.summary) return '프로젝트 현황 데이터가 없습니다.';
  const s = result.summary;
  const lines = [
    `전체 현황 (${s.horizon === 'short' ? '단기' : '장기'}) · 항목 ${s.plans}건 | 완료 ${s.done} · 배포대기 ${s.pendingDeploy} · 진행 ${s.inProgress} · 미확인 ${s.unverified} · 잔여 ${s.remaining}`,
    `버전: 설치 ${s.installedVersion || '미확인'} / 개발 ${s.devVersion || '미확인'} | 확인필요 ${s.needsUser} · 멈춤 ${s.stalled}`
  ];
  const stateIcon = { done: '✅', pending_deploy: '🟡', in_progress: '🔵', unverified: '⚠️', not_started: '⚪' };
  const confTag = { linked: '', estimated: ' [추정]', unknown: ' [미확인]' };
  for (const it of (result.items || []).slice(0, maxItems)) {
    const ver = it.state === 'pending_deploy' ? `배포대기(${it.devVersion || 'dev'})` : (it.firstVersion ? `v${it.firstVersion}` : it.state);
    lines.push(`${stateIcon[it.state] || '·'} [${it.id}] ${it.title} — ${ver}${confTag[it.confidence] || ''}${it.owner ? ` · ${it.owner}` : ''}`);
  }
  if ((result.items || []).length > maxItems) {
    lines.push(`… 외 ${result.items.length - maxItems}건 (filter 또는 itemId로 상세 조회)`);
  }
  return lines.join('\n');
}

module.exports = {
  loadGitIndex,
  buildProjectStatus,
  formatCompactProjectStatus,
  createProjectLinksTable,
  linkEntities,
  clearLedgerCache,
  compareSemver
};

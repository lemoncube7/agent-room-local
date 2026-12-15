'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

// 1. ARCHITECTURE.md <-> docs/architecture/*.md completeness
const archMd = read('ARCHITECTURE.md');
const archDir = path.join(root, 'docs', 'architecture');
const areaFiles = fs.readdirSync(archDir).filter(f => f.endsWith('.md')).sort();
assert(areaFiles.length > 0, 'docs/architecture/ must contain area docs');
for (const file of areaFiles) {
  const rel = 'docs/architecture/' + file;
  assert(archMd.includes(rel), `ARCHITECTURE.md is missing index link for ${rel}`);
}

// 2. Relative markdown links in AGENTS.md, ARCHITECTURE.md, and docs/architecture/*.md must resolve to real files
const docsToCheck = ['AGENTS.md', 'ARCHITECTURE.md', ...areaFiles.map(f => 'docs/architecture/' + f)];
const brokenLinks = [];
for (const relDoc of docsToCheck) {
  const docDir = path.dirname(path.join(root, relDoc));
  const content = read(relDoc).replace(/```[\s\S]*?```/g, '');
  for (const m of content.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
    const rawTarget = m[1];
    if (/^(?:https?:|mailto:|file:|#)/i.test(rawTarget)) continue;
    const cleanTarget = rawTarget.split('#')[0].split('?')[0];
    if (!cleanTarget) continue;
    const resolved = path.resolve(docDir, cleanTarget);
    if (!fs.existsSync(resolved)) brokenLinks.push(`${relDoc} -> ${rawTarget}`);
  }
}
assert.deepEqual(brokenLinks, [], `Broken relative doc links:\n${brokenLinks.join('\n')}`);

// 3. hub.cjs ASSISTANT_ACTIONS keys must match index.html splitAssistantActions allowed set (minus report_issue)
const hubSrc = read('hub.cjs');
const indexHtml = read('index.html');
const actionsMatch = hubSrc.match(/const ASSISTANT_ACTIONS\s*=\s*\{([\s\S]*?)\n\};/);
assert(actionsMatch, 'Could not find ASSISTANT_ACTIONS in hub.cjs');
const hubActions = [...actionsMatch[1].matchAll(/^\s*([a-z0-9_]+)\s*:/gm)].map(m => m[1]).sort();
const uiAllowedMatch = indexHtml.match(/function splitAssistantActions[\s\S]*?const allowed\s*=\s*new Set\(\[([^\]]+)\]\)/);
assert(uiAllowedMatch, 'Could not find splitAssistantActions allowed set in index.html');
const uiActions = [...uiAllowedMatch[1].matchAll(/'([a-z0-9_]+)'/g)].map(m => m[1]).filter(x => x !== 'report_issue').sort();
assert.deepEqual(uiActions, hubActions, 'index.html splitAssistantActions allowed set is out of sync with hub.cjs ASSISTANT_ACTIONS');

// 4. remote-site/handler.mjs must derive siteVersion from release.json (SSOT) and release.json must have a valid semver
const handlerSrc = read('remote-site/handler.mjs');
const releaseJson = JSON.parse(read('remote-site/release.json'));
assert(/^\d+\.\d+\.\d+$/.test(String(releaseJson.siteVersion || '')), `Invalid siteVersion in remote-site/release.json: ${releaseJson.siteVersion}`);
assert(handlerSrc.includes("release.json") && handlerSrc.includes("release.siteVersion"), 'remote-site/handler.mjs must read siteVersion from release.json');

// 5. 문서 ↔ 코드 연동 (작업 #119)
// (a) 코드의 `// @arch <문서번호>#<앵커>` 꼬리표는 docs/architecture/<문서번호>-*.md에 그 앵커(GitHub식 slug)가 있어야 한다.
// (b) 문서 역할 표의 `파일` `함수` 행은 그 파일에 함수(또는 const/let/var) 정의가 실제로 있어야 한다.
// (c) 작업 단위·협업 작업·맥락 자르기 함수는 사라지지 않았고 꼬리표가 붙어 있어야 한다.
const slugify = text => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
const headingAnchors = rel => new Set([...read(rel).replace(/```[\s\S]*?```/g, '').matchAll(/^#{1,6}\s+(.+?)\s*$/gm)].map(m => slugify(m[1])));
const archProblems = [];
const codeFiles = [
  ...fs.readdirSync(root).filter(f => /\.(cjs|mjs)$/.test(f) && f !== 'doc-sync-test.cjs'),
  ...fs.readdirSync(path.join(root, 'remote-site')).filter(f => /\.(mjs|js)$/.test(f)).map(f => 'remote-site/' + f),
];
for (const rel of codeFiles) {
  read(rel).split('\n').forEach((line, index) => {
    for (const m of line.matchAll(/\/\/\s*@arch\s+(\d{2})#(\S+)/g)) {
      const docs = areaFiles.filter(f => f.startsWith(m[1] + '-'));
      if (!docs.length) { archProblems.push(`${rel}:${index + 1} @arch ${m[1]}#${m[2]} — no docs/architecture/${m[1]}-*.md`); continue; }
      const anchors = new Set(docs.flatMap(f => [...headingAnchors('docs/architecture/' + f)]));
      if (!anchors.has(m[2])) archProblems.push(`${rel}:${index + 1} @arch ${m[1]}#${m[2]} — anchor not found in ${docs.join(', ')}`);
    }
  });
}
assert.deepEqual(archProblems, [], `Broken @arch anchors:\n${archProblems.join('\n')}`);

const roleProblems = [];
for (const file of areaFiles) {
  let inCode = false;
  read('docs/architecture/' + file).split('\n').forEach((line, index) => {
    if (/^\s*```/.test(line)) { inCode = !inCode; return; }
    if (inCode) return;
    const m = line.match(/^\|\s*`([^`]+)`\s+`([A-Za-z_$][\w$]*)`\s*\|/);
    if (!m) return;
    const [, target, name] = m;
    const targetPath = path.join(root, target);
    if (!fs.existsSync(targetPath)) { roleProblems.push(`${file}:${index + 1} ${target} — file not found`); return; }
    const defined = new RegExp(`(?:function\\s+|(?:const|let|var)\\s+)${name.replace(/\$/g, '\\$')}\\b`).test(read(target));
    if (!defined) roleProblems.push(`${file}:${index + 1} ${target} \`${name}\` — function/const not defined in ${target}`);
  });
}
assert.deepEqual(roleProblems, [], `Role table names missing from code:\n${roleProblems.join('\n')}`);

const unitNames = ['unitRootSeq', 'unitKind', 'ensureUnit', 'setUnitChecklist', 'setUnitItem', 'closeUnit', 'recordArchNote', 'applyUnitTags', 'unitCardFields', 'unitOnlyCard', 'unitBlock'];
const collabNames = ['checkCollabJobs', 'buildJob', 'finishJob', 'jobTaskState'];
const tagProblems = [];
const hubLines = read('hub.cjs').split('\n');
const requireTag = (file, lines, name, anchor) => {
  const at = lines.findIndex(line => new RegExp(`^function\\s+${name}\\b`).test(line));
  if (at < 0) { tagProblems.push(`${file} function ${name} is missing (renamed or removed)`); return; }
  if (!lines.slice(Math.max(0, at - 2), at).some(line => line.trim() === `// @arch 03#${anchor}`)) tagProblems.push(`${file} ${name} has no "// @arch 03#${anchor}" tag above it`);
};
for (const name of unitNames) requireTag('hub.cjs', hubLines, name, '작업-단위-흐름');
for (const name of collabNames) requireTag('hub.cjs', hubLines, name, '협업-작업-흐름');
const ctxLines = read('context-clip.cjs').split('\n');
for (const name of ['clipText', 'clipContext']) requireTag('context-clip.cjs', ctxLines, name, '맥락-자르기');
// 08-decisions: items still listed under 예정/보류 are sent to agents as open (decisionsBlock); finished ones must move to "끝난 것" (#7838).
{
  let sec='';const stale=[];
  for(const l of read('docs/architecture/08-decisions.md').split(/\r?\n/)){if(l.startsWith('## '))sec=l.slice(3).trim();if((sec==='예정'||sec==='보류')&&/^- \*\*/.test(l)&&/(구현|반영) 완료/.test(l))stale.push(l.slice(0,80));}
  assert.deepEqual(stale,[],'08-decisions: move finished items from 예정/보류 to "끝난 것"');
}
assert.deepEqual(tagProblems, [], `Architecture tags out of sync:\n${tagProblems.join('\n')}`);

console.log(`Passed: doc-sync checks (${docsToCheck.length} docs, ${hubActions.length} assistant actions, siteVersion ${releaseJson.siteVersion}, ${codeFiles.length} code files @arch scan, role tables, unit/collab/clip tags).`);

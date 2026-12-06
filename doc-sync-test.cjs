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

console.log(`Passed: doc-sync checks (${docsToCheck.length} docs, ${hubActions.length} assistant actions, siteVersion ${releaseJson.siteVersion}).`);

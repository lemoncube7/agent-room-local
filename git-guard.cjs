'use strict';
// @arch 03#공동-편집-커밋-보호
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function normalizeRel(p) {
  return String(p || '')
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

function parseFileScope(filesText) {
  const rawList = Array.isArray(filesText)
    ? filesText
    : String(filesText || '').split(/[,;\n·]+/);
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const norm = normalizeRel(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function scopesOverlap(a, b) {
  const na = normalizeRel(a);
  const nb = normalizeRel(b);
  if (!na || !nb) return false;
  return na === nb || na.startsWith(nb + '/') || nb.startsWith(na + '/');
}

function collectRepoRoots(project) {
  if (!project || !fs.existsSync(project)) return [];
  const resolvedProject = path.resolve(project);
  const candidates = [resolvedProject];
  try {
    for (const entry of fs.readdirSync(resolvedProject, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
        candidates.push(path.join(resolvedProject, entry.name));
      }
    }
  } catch {}
  const docsArch = path.join(resolvedProject, 'docs', 'architecture');
  if (fs.existsSync(docsArch)) candidates.push(docsArch);

  const seen = new Set();
  const repos = [];
  for (const dir of candidates) {
    const abs = path.resolve(dir);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (fs.existsSync(path.join(abs, '.git'))) repos.push(abs);
  }
  return repos;
}

function runGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch {
    return null;
  }
}

function splitLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map(l => normalizeRel(l))
    .filter(Boolean);
}

function gitSnapshot(project) {
  const roots = collectRepoRoots(project);
  if (!roots.length) {
    return { isGit: false, head: null, staged: [], unstaged: [], untracked: [], repos: [] };
  }
  const resolvedProject = path.resolve(project);
  const stagedSet = new Set();
  const unstagedSet = new Set();
  const untrackedSet = new Set();
  const repos = [];

  for (const repo of roots) {
    const relPrefix = normalizeRel(path.relative(resolvedProject, repo));
    const prefix = p => (relPrefix ? relPrefix + '/' + p : p);
    const headRaw = runGit(repo, ['rev-parse', 'HEAD']);
    const head = headRaw ? headRaw.trim() : null;
    const staged = splitLines(runGit(repo, ['diff', '--cached', '--name-only'])).map(prefix);
    const unstaged = splitLines(runGit(repo, ['diff', '--name-only'])).map(prefix);
    const untracked = splitLines(runGit(repo, ['ls-files', '--others', '--exclude-standard'])).map(prefix);
    staged.forEach(f => stagedSet.add(f));
    unstaged.forEach(f => unstagedSet.add(f));
    untracked.forEach(f => untrackedSet.add(f));
    repos.push({ repo, rel: relPrefix || '.', head, staged, unstaged, untracked });
  }

  return {
    isGit: true,
    head: repos[0]?.head || null,
    staged: [...stagedSet],
    unstaged: [...unstagedSet],
    untracked: [...untrackedSet],
    repos
  };
}

function detectParallelConflicts(activeTasks, currentMember, plannedFiles) {
  const mine = parseFileScope(plannedFiles);
  if (!mine.length || !Array.isArray(activeTasks)) return [];
  const conflicts = [];
  const seen = new Set();
  for (const task of activeTasks) {
    if (!task || task.status === 'done') continue;
    if (currentMember && task.owner && task.owner === currentMember) continue;
    if (!task.owner || !task.files) continue;
    const peerFiles = parseFileScope(task.files);
    for (const mf of mine) {
      for (const pf of peerFiles) {
        if (!scopesOverlap(mf, pf)) continue;
        const key = `${task.id}|${mf}|${pf}`;
        if (seen.has(key)) continue;
        seen.add(key);
        conflicts.push({
          file: mf,
          peerFile: pf,
          taskId: task.id,
          owner: task.owner,
          ownerName: task.owner_name || 'peer',
          status: task.status
        });
      }
    }
  }
  return conflicts;
}

function checkCommitScope({ project, plannedFiles, baseline, peerTasks, currentMember } = {}) {
  const snap = gitSnapshot(project);
  if (!snap.isGit) {
    return {
      ok: true,
      isGit: false,
      safeToCommit: true,
      foreignStaged: [],
      outOfScopeStaged: [],
      overlappingPeers: [],
      baselinePreserved: true,
      warning: null
    };
  }

  const planned = parseFileScope(plannedFiles);
  const baseStaged = new Set(parseFileScope(baseline?.staged || []));
  const baseUnstaged = parseFileScope(baseline?.unstaged || []);
  const stagedSet = new Set(snap.staged);
  const unstagedSet = new Set(snap.unstaged);

  const activePeers = Array.isArray(peerTasks)
    ? peerTasks.filter(t => t && t.status !== 'done' && (!currentMember || !t.owner || t.owner !== currentMember))
    : [];

  const foreignStaged = [];
  const outOfScopeStaged = [];

  const repoPrefixes = snap.repos.map(r => r.rel).filter(r => r && r !== '.');
  const fileMatchesScope = (file, scope) => {
    if (scopesOverlap(file, scope)) return true;
    for (const pre of repoPrefixes) {
      if (file.startsWith(pre + '/') && scopesOverlap(file.slice(pre.length + 1), scope)) return true;
    }
    return false;
  };
  for (const file of snap.staged) {
    const inPlanned = planned.some(p => fileMatchesScope(file, p));
    const peerOwner = activePeers.find(t => parseFileScope(t.files).some(pf => fileMatchesScope(file, pf)));
    if (baseStaged.has(file) && !inPlanned) {
      foreignStaged.push({ file, reason: 'baseline_staged' });
      continue;
    }
    if (peerOwner && !inPlanned) {
      foreignStaged.push({
        file,
        reason: 'peer_task',
        taskId: peerOwner.id,
        owner: peerOwner.owner,
        ownerName: peerOwner.owner_name || 'peer'
      });
      continue;
    }
    if (planned.length > 0 && !inPlanned) {
      outOfScopeStaged.push(file);
    }
  }

  const overlappingPeers = detectParallelConflicts(activePeers, currentMember, planned);
  const baselinePreserved =
    [...baseStaged].every(f => stagedSet.has(f) || planned.some(p => fileMatchesScope(f, p))) &&
    baseUnstaged.every(f => unstagedSet.has(f) || stagedSet.has(f) || planned.some(p => fileMatchesScope(f, p)));

  const safeToCommit = foreignStaged.length === 0 && outOfScopeStaged.length === 0;
  const parts = [];
  if (foreignStaged.length) {
    parts.push('타인/기존 기준선 스테이징 파일 포함(커밋 보류·조율 필요): ' + foreignStaged.map(x => x.file).join(', '));
  }
  if (outOfScopeStaged.length) {
    parts.push('담당 범위 밖 스테이징 파일: ' + outOfScopeStaged.join(', '));
  }
  if (overlappingPeers.length) {
    parts.push('동료 활성 작업과 담당 파일 겹침: ' + overlappingPeers.map(c => `#${c.taskId} ${c.ownerName}(${c.file})`).join(', '));
  }

  return {
    ok: true,
    isGit: true,
    head: snap.head,
    staged: snap.staged,
    unstaged: snap.unstaged,
    untracked: snap.untracked,
    safeToCommit,
    foreignStaged,
    outOfScopeStaged,
    overlappingPeers,
    baselinePreserved,
    warning: parts.length ? parts.join(' | ') : null
  };
}

module.exports = {
  normalizeRel,
  parseFileScope,
  scopesOverlap,
  gitSnapshot,
  detectParallelConflicts,
  checkCommitScope
};

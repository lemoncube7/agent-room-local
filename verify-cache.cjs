'use strict';
// @arch 03#검증-재사용-보고-간소화
// Verification reuse cache & compact handoff summary (wired in #8155 Item 6)
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const DEFAULT_TTL_MS = 6 * 3600 * 1000;

function runGitReadOnly(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 6000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch {
    return null;
  }
}

function hashFile(absPath) {
  try {
    const buf = fs.readFileSync(absPath);
    return createHash('sha256').update(buf).digest('hex').slice(0, 16);
  } catch {
    return 'missing';
  }
}

function computeVerifyFingerprint({ project, testCmd = '', testFile = '', watchFiles = [] } = {}) {
  const root = project && fs.existsSync(project) ? path.resolve(project) : '';
  let head = 'nogit';
  let statusText = '';
  let dirty = false;
  if (root && fs.existsSync(path.join(root, '.git'))) {
    const h = runGitReadOnly(root, ['rev-parse', 'HEAD']);
    if (h) head = h.trim();
    const st = runGitReadOnly(root, ['status', '--porcelain']);
    if (st !== null) {
      statusText = st.trim();
      dirty = statusText.length > 0;
    }
  }
  const filesToHash = [];
  if (testFile) filesToHash.push(testFile);
  for (const f of Array.isArray(watchFiles) ? watchFiles : []) {
    if (typeof f === 'string' && f.trim()) filesToHash.push(f.trim());
  }
  const uniqueFiles = [...new Set(filesToHash.map(f => f.replace(/\\/g, '/')))].sort();
  const fileHashes = {};
  for (const rel of uniqueFiles) {
    const abs = root ? path.resolve(root, rel) : path.resolve(rel);
    fileHashes[rel] = hashFile(abs);
  }
  // If dirty and no explicit watchFiles were given, include hashes of dirty files (capped at 40) so edits invalidate cache.
  const dirtyHashes = {};
  if (dirty && root) {
    const dirtyLines = statusText.split(/\r?\n/).filter(Boolean).slice(0, 40);
    for (const line of dirtyLines) {
      const rel = line.slice(3).trim().replace(/^"|"$/g, '');
      if (rel) dirtyHashes[rel] = hashFile(path.resolve(root, rel));
    }
  }
  const envInfo = `${process.platform}:${process.arch}:node-${process.version}`;
  const codeHash = createHash('sha256')
    .update(JSON.stringify({ head, statusText, fileHashes, dirtyHashes }))
    .digest('hex')
    .slice(0, 24);
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ cmd: String(testCmd || '').trim(), codeHash, envInfo }))
    .digest('hex')
    .slice(0, 32);
  return { fingerprint, commitSha: head, dirty, codeHash, envInfo };
}

function createVerifyCache({ db, one, all, run }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS verification_cache (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      dirty INTEGER NOT NULL DEFAULT 0,
      test_cmd TEXT NOT NULL,
      test_file TEXT,
      code_hash TEXT NOT NULL,
      env_info TEXT NOT NULL,
      exit_code INTEGER NOT NULL,
      pass_marker TEXT,
      log_path TEXT,
      actor TEXT,
      room TEXT,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS verify_cache_fp ON verification_cache(fingerprint, id DESC);
  `);

  function record({ project, testCmd, testFile = null, watchFiles = [], exitCode, passMarker = '', logPath = null, actor = null, room = null, now = Date.now() }) {
    const fp = computeVerifyFingerprint({ project, testCmd, testFile, watchFiles });
    const at = new Date(now).toISOString();
    const res = run(
      `INSERT INTO verification_cache(fingerprint,commit_sha,dirty,test_cmd,test_file,code_hash,env_info,exit_code,pass_marker,log_path,actor,room,at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      fp.fingerprint, fp.commitSha, fp.dirty ? 1 : 0, String(testCmd || '').trim(),
      testFile || null, fp.codeHash, fp.envInfo, Number(exitCode),
      passMarker ? String(passMarker).slice(0, 240) : null,
      logPath ? String(logPath).slice(0, 300) : null,
      actor || null, room || null, at
    );
    return { id: Number(res.lastInsertRowid), ...fp, exitCode: Number(exitCode), passMarker: passMarker || null, at };
  }

  function lookup({ project, testCmd, testFile = null, watchFiles = [], ttlMs = DEFAULT_TTL_MS, requireFresh = false, highImpact = false, finalRelease = false, now = Date.now() }) {
    const fp = computeVerifyFingerprint({ project, testCmd, testFile, watchFiles });
    const row = one('SELECT * FROM verification_cache WHERE fingerprint=? ORDER BY id DESC LIMIT 1', fp.fingerprint);
    if (!row) return { hit: false, reusable: false, reason: 'no_record', ...fp };
    const ageMs = Math.max(0, now - Date.parse(row.at || 0));
    const passed = row.exit_code === 0 && Boolean(row.pass_marker);
    if (!passed) return { hit: true, reusable: false, reason: 'last_failed', entry: row, ageMs, ...fp };
    if (ageMs > ttlMs) return { hit: true, reusable: false, reason: 'expired', entry: row, ageMs, ...fp };
    if (requireFresh || finalRelease) {
      return {
        hit: true,
        reusable: false,
        reason: finalRelease ? 'final_release_requires_fresh_run' : 'fresh_required',
        entry: row,
        ageMs,
        ...fp
      };
    }
    return {
      hit: true,
      reusable: true,
      independentReviewNote: highImpact ? '핵심 변경 포함: 기존 통과 근거 참고 가능하나 핵심 경로 독립 재확인 권장' : null,
      entry: row,
      ageMs,
      ...fp
    };
  }

  function recent(room = null, limit = 20) {
    const cap = Math.max(1, Math.min(50, Number(limit) || 20));
    return room
      ? all('SELECT * FROM verification_cache WHERE room=? ORDER BY id DESC LIMIT ?', room, cap)
      : all('SELECT * FROM verification_cache ORDER BY id DESC LIMIT ?', cap);
  }

  return { record, lookup, recent };
}

function formatCompactWorkSummary({ taskId, status = '완료', commit = null, changedFiles = [], testsPassed = [], testsFailed = [], unverified = [], nextStep = null, detailSeq = null } = {}) {
  const files = Array.isArray(changedFiles) ? changedFiles.filter(Boolean) : [];
  const passed = Array.isArray(testsPassed) ? testsPassed.filter(Boolean) : [];
  const failed = Array.isArray(testsFailed) ? testsFailed.filter(Boolean) : [];
  const unv = Array.isArray(unverified) ? unverified.filter(Boolean) : [];
  const lines = [];
  if (taskId != null) lines.push(`작업 #${taskId}`);
  lines.push(`상태: ${status}`);
  if (commit) lines.push(`커밋: ${String(commit).slice(0, 12)}`);
  if (files.length) {
    const shown = files.slice(0, 4).join(', ') + (files.length > 4 ? ` 외 ${files.length - 4}개` : '');
    lines.push(`변경: ${files.length}개 파일 (${shown})`);
  }
  if (passed.length || failed.length) {
    lines.push(`시험: 통과 ${passed.length}건` + (failed.length ? ` · 실패 ${failed.length}건 (${failed.slice(0, 3).join(', ')})` : ''));
  }
  if (unv.length) lines.push(`미검증: ${unv.join(', ')}`);
  if (nextStep) lines.push(`다음: ${nextStep}`);
  if (detailSeq) lines.push(`상세: read_room seq ${detailSeq} (full:true)`);
  return lines.join('\n');
}

module.exports = {
  DEFAULT_TTL_MS,
  computeVerifyFingerprint,
  createVerifyCache,
  formatCompactWorkSummary
};

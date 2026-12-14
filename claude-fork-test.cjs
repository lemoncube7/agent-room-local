'use strict';
const { removeTempRoot } = require('./temp-cleanup.cjs');
// A-6: Claude 세션이 사용자의 Claude Code 창에 열려 있으면 방은 그 세션을 갈래(--fork-session)로 이어 쓴다.
// 우리 자신의 --print 실행(entrypoint sdk-cli)이나 닫힌 세션은 그대로 이어 쓴다.
// 실행: node claude-fork-test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-fork-'));
process.env.USERPROFILE = home; process.env.HOME = home;
const {_buildStreamArgs: build} = require('./managed-codex.cjs');
const sessions = path.join(home, '.claude', 'sessions');
fs.mkdirSync(sessions, {recursive: true});
const window = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], {stdio: 'ignore', windowsHide: true});
const write = (pid, sessionId, entrypoint) =>
  fs.writeFileSync(path.join(sessions, pid + '.json'), JSON.stringify({pid, sessionId, kind: 'interactive', entrypoint}));
try {
  const open = 'aaaaaaaa-0000-4000-8000-000000000001';
  const ours = 'aaaaaaaa-0000-4000-8000-000000000002';
  const closed = 'aaaaaaaa-0000-4000-8000-000000000003';
  write(window.pid, open, 'cli');
  write(window.pid + 1000000, closed, 'cli'); // pid that is not running
  fs.writeFileSync(path.join(sessions, 'junk.json'), '{');
  const args = session => build('claude', session, null, null, {permission: 'dev'});
  assert.ok(args(open).includes('--fork-session'), 'open in a window: fork');
  assert.equal(args(open)[args(open).indexOf('--resume') + 1], open);
  write(window.pid, ours, 'sdk-cli');
  assert.ok(!args(ours).includes('--fork-session'), 'our own print run: resume in place');
  assert.ok(!args(closed).includes('--fork-session'), 'closed window: resume in place');
  assert.ok(!args(null).includes('--resume'), 'new session');
  console.log('Passed: Claude session open in a window is resumed as a fork; own print runs and closed sessions resume in place.');
} finally {
  window.kill();
  removeTempRoot(home);
}

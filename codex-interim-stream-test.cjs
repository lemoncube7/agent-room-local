'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-codex-stream-'));
const mockCodex = path.join(tmpDir, 'mock-codex.cjs');
const progressFile = path.join(tmpDir, 'progress.json');
const interimFile = path.join(tmpDir, 'interim.jsonl');
const inboxFile = path.join(tmpDir, 'inbox.jsonl');
fs.writeFileSync(inboxFile, '');

fs.writeFileSync(mockCodex, `
const { createInterface } = require('node:readline');
const rl = createInterface({ input: process.stdin });
rl.on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'th-1' } } }) + '\\n');
  } else if (msg.method === 'turn/start') {
    const threadId = msg.params.threadId;
    const turnId = 'turn-1';
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }) + '\\n');

    // 1. Pre-tool message + tool execution -> must flush to interimFile
    process.stdout.write(JSON.stringify({
      method: 'item/completed',
      params: { threadId, turnId, item: { type: 'agentMessage', text: '코드 확인 중입니다.' } }
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      method: 'item/started',
      params: { threadId, turnId, item: { type: 'commandExecution', command: 'dir' } }
    }) + '\\n');

    // 2. Final answer streamed via item/agentMessage/delta while turn is still running
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, delta: '실시간 ' }
      }) + '\\n');
    }, 80);
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, delta: '스트리밍 결과입니다.' }
      }) + '\\n');
    }, 180);

    // 3. Final item/completed arrives, then >1300ms delay before turn/completed
    //    (Previously the 1200ms timer flushed the final answer as interim and replaced reply with [[AGENT_ROOM_NO_REPLY]].)
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        method: 'item/completed',
        params: { threadId, turnId, item: { type: 'agentMessage', text: '실시간 스트리밍 결과입니다.' } }
      }) + '\\n');
    }, 260);

    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        method: 'turn/completed',
        params: { threadId, turnId, turn: { id: turnId, status: 'completed' } }
      }) + '\\n');
    }, 1650);
  }
});
`);

process.env.AGENT_ROOM_CODEX = mockCodex;
process.env.AGENT_ROOM_PROJECT = tmpDir;

(async () => {
  const seenPreviews = [];
  let finished = false;
  const poller = setInterval(() => {
    if (finished) return;
    try {
      const p = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
      if (p.preview && seenPreviews[seenPreviews.length - 1] !== p.preview) {
        seenPreviews.push(p.preview);
      }
    } catch {}
  }, 30);

  try {
    const managed = require('./managed-codex.cjs');
    const result = await managed.runCodex(tmpDir, '테스트 프롬프트', null, 'codex', null, null, {
      inboxFile,
      progressFile,
      interimFile,
      permission: 'dev'
    });
    finished = true;
    clearInterval(poller);

    // Verify pre-tool interim was written, and final answer was NOT swallowed into [[AGENT_ROOM_NO_REPLY]]
    const interims = fs.readFileSync(interimFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.deepEqual(interims, ['코드 확인 중입니다.']);
    assert.equal(result.reply, '실시간 스트리밍 결과입니다.');

    // Verify live streaming preview appeared in progressFile BEFORE turn/completed
    assert.ok(
      seenPreviews.some(p => p.includes('실시간')),
      `Expected live delta preview while running, got: ${JSON.stringify(seenPreviews)}`
    );

    console.log('Passed: Codex pre-tool interim flushes cleanly, final reply is never swallowed, and live deltas stream to progressFile.');
  } finally {
    clearInterval(poller);
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
})();

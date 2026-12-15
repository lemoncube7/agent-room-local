'use strict';
// Usage instrumentation test (#8155 Stage 1):
// Verifies cache_creation / uncached_input / tool_stats / usage_source (measured vs estimated vs uncollected)
// across managed-codex.cjs (sumUsage, parseCodex, recordToolStat), hub.cjs (recordTurnUsage, roomUsageMetrics),
// and work-insights.cjs (modelEfficiency).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const { sumUsage, parseCodex, recordToolStat, applyAgyCumulativeDelta, stripFlushedAgyInterims } = require('./managed-codex.cjs');
const { modelEfficiency } = require('./work-insights.cjs');

// 1. Claude-style sumUsage splits uncached, cache_read, cache_creation, and total input
const claudeTarget = { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
sumUsage(claudeTarget, {
  input_tokens: 1200,
  cache_read_input_tokens: 100000,
  cache_creation_input_tokens: 4500,
  output_tokens: 800,
  total_cost_usd: 0.12
}, 1);
assert.equal(claudeTarget.uncachedInputTokens, 1200);
assert.equal(claudeTarget.cachedInputTokens, 100000);
assert.equal(claudeTarget.cacheCreationInputTokens, 4500);
assert.equal(claudeTarget.inputTokens, 105700);
assert.equal(claudeTarget.outputTokens, 800);

// 2. Codex-style sumUsage + parseCodex toolStats breakdown
const codexStdout = [
  JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }),
  JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'node test.cjs', exit_code: 0, aggregated_output: 'ok '.repeat(40) } }),
  JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'room', tool: 'read_room', arguments: { limit: 5 }, result: { ok: true } } }),
  JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5000, cached_input_tokens: 3200, output_tokens: 400 } })
].join('\n');
const parsed = parseCodex(codexStdout, null);
assert.equal(parsed.usage.uncachedInputTokens, 1800);
assert.equal(parsed.usage.cachedInputTokens, 3200);
assert.equal(parsed.usage.cacheCreationInputTokens, 0);
assert.equal(parsed.usage.toolStats.command_execution.calls, 1);
assert.equal(parsed.usage.toolStats.command_execution.source, 'estimated');
assert.ok(parsed.usage.toolStats.command_execution.estTokens > 0);
assert.equal(parsed.usage.toolStats['mcp:room/read_room'].calls, 1);

recordToolStat(claudeTarget, 'Read', { calls: 2, inputChars: 40, outputChars: 3960 });
assert.equal(claudeTarget.toolStats.Read.calls, 2);
assert.equal(claudeTarget.toolStats.Read.estTokens, 1000);

// 3. hub.cjs recordTurnUsage & roomUsageMetrics + work-insights.cjs modelEfficiency
const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE rooms(id TEXT PRIMARY KEY);
  CREATE TABLE room_ranking(room TEXT, mode TEXT);
  CREATE TABLE messages(seq INTEGER PRIMARY KEY, room TEXT, author TEXT, recipient TEXT, request TEXT, relay_root INTEGER, retracted INTEGER DEFAULT 0, created TEXT);
  CREATE TABLE work_units(seq INTEGER, room TEXT, closed_at TEXT, review TEXT, created TEXT);
  CREATE TABLE reply_plans(seq INTEGER, coordinate_mode TEXT);
  INSERT INTO rooms VALUES ('r1');
  INSERT INTO room_ranking VALUES ('r1','ranking');
  INSERT INTO messages VALUES (10,'r1','human:r1',NULL,'u:10',NULL,0,'2026-12-16T00:00:00Z');
`);

const source = fs.readFileSync(path.join(__dirname, 'hub.cjs'), 'utf8');
const start = source.indexOf('function unitRootSeq('), end = source.indexOf('function unitKind(', start);
assert.ok(start >= 0 && end > start);
const sql = method => (query, ...args) => db.prepare(query)[method](...args);
const context = vm.createContext({ db, one: sql('get'), all: sql('all'), run: sql('run'), jobCache: new Map(), isPublicUnitMsg: m => !m.recipient && !m.retracted, console });
vm.runInContext(source.slice(start, end), context);

context.recordTurnUsage('r1', 10, 'execution', 'claude', 'sonnet', claudeTarget, { member: 'm1', effort: 'medium', ok: true, durationMs: 3200 });
context.recordTurnUsage('r1', 10, 'execution', 'codex', 'gpt-6.2', parsed.usage, { member: 'm2', effort: 'low', ok: true, durationMs: 1800 });
context.recordTurnUsage('r1', 10, 'execution', 'agy', 'gemini-4', { inputTokens: 0, outputTokens: 0 }, { member: 'm3', ok: true, durationMs: 900 });

const metrics = context.roomUsageMetrics('r1');
assert.equal(metrics.total.runs, 3);
assert.equal(metrics.total.measured, 2);
assert.equal(metrics.total.uncollectedRuns, 1);
assert.equal(metrics.total.cacheCreation, 4500);
assert.equal(metrics.total.uncachedInput, 3000);
assert.equal(metrics.models.length, 3);
assert.equal(metrics.tools[0].tool, 'Read');
assert.equal(metrics.tools[0].estTokens, 1000);
assert.equal(metrics.tools[0].source, 'estimated');

const eff = modelEfficiency(db, 'r1');
const sonnetRow = eff.find(m => m.model === 'sonnet');
const agyRow = eff.find(m => m.model === 'gemini-4');
assert.equal(sonnetRow.cacheCreationTokens, 4500);
assert.equal(sonnetRow.uncachedInputTokens, 1200);
assert.equal(sonnetRow.measuredTurns, 1);
assert.equal(agyRow.uncollectedTurns, 1);

// 5) agy cumulative-to-delta usage (including disk persistence across hub restart) & flushedInterim control-tag preservation
const os = require('node:os');
const tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-agy-base-'));
const tmpBaseFile = path.join(tmpBaseDir, 'agy-usage-baselines.json');
try {
  const agyTurn1 = applyAgyCumulativeDelta('conv-1', { inputTokens: 100000, cachedInputTokens: 150000, cacheCreationInputTokens: 2000, uncachedInputTokens: 5000, outputTokens: 1200, costUsd: 0 }, { baselineFile: tmpBaseFile, resetCache: true });
  assert.equal(agyTurn1.inputTokens, 100000);
  assert.equal(agyTurn1.cachedInputTokens, 100000, 'cached must never exceed input');
  // Simulate hub restart via resetCache:true -> must reload baseline from disk and still compute delta!
  const agyTurn2 = applyAgyCumulativeDelta('conv-1', { inputTokens: 108500, cachedInputTokens: 107000, cacheCreationInputTokens: 2500, uncachedInputTokens: 6500, outputTokens: 1900, costUsd: 0 }, { baselineFile: tmpBaseFile, resetCache: true });
  assert.equal(agyTurn2.inputTokens, 8500, 'second turn across hub restart records delta from disk baseline, not cumulative');
  assert.equal(agyTurn2.cachedInputTokens, 7000);
  assert.equal(agyTurn2.outputTokens, 700);
} finally {
  fs.rmSync(tmpBaseDir, { recursive: true, force: true });
}

const fullAgyReply = '요약 본문\n[[ITEM: 2 done: 근거 2]]\n[[ITEM: 3 done: 아주 긴 근거 remote-site/smoke 통과]]\n[[CALL:수소 4]]\n[[DONE]]';
const clippedInterim = fullAgyReply.slice(0, fullAgyReply.indexOf('smoke')); // mid-tag 4000-char style clip
const preserved = stripFlushedAgyInterims(fullAgyReply, [clippedInterim]);
assert.ok(preserved.includes('[[ITEM: 2 done: 근거 2]]'), 'control tag from flushed prefix must survive');
assert.ok(preserved.includes('[[ITEM: 3 done: 아주 긴 근거 remote-site/smoke 통과]]'), 'mid-tag clipped line must survive intact');
assert.ok(preserved.includes('[[CALL:수소 4]]'));

console.log('Passed: usage instrumentation (cache_creation, uncached_input, tool_stats, measured vs uncollected, agy delta & interim tag safety).');

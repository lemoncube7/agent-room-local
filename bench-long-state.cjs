'use strict';
// 긴 대화 state 응답 실측 (#139). 실행 중인 허브에 방 화면과 같은 /state 요청을 순차로 보내
// 첫 바이트가 오기까지(서버 처리+대기), 전체 수신 시간, 전송·해제 크기를 잰다. 창을 띄우지 않는다.
// 실행: node bench-long-state.cjs [hubJsonPath] [roomId] [runs=3]
// 기본 hubJsonPath = E:/Agent-Room/local/hub.json, roomId 생략 시 메시지가 가장 많은 방을 DB에서 고른다(읽기 전용).
// 토큰·주소는 출력하지 않는다.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');

const hubJson = process.argv[2] || path.join('E:', 'Agent-Room', 'local', 'hub.json');
const hub = JSON.parse(fs.readFileSync(hubJson, 'utf8'));
const base = new URL(hub.url);
const runs = Number(process.argv[4] || 3);

function get(pathAndQuery) {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    let ttfb = null;
    const req = http.get({
      hostname: base.hostname,
      port: base.port,
      path: pathAndQuery,
      headers: { Authorization: `Bearer ${hub.token}`, 'Accept-Encoding': 'gzip' },
      timeout: 120000,
    }, res => {
      ttfb = Number(process.hrtime.bigint() - started) / 1e6;
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const total = Number(process.hrtime.bigint() - started) / 1e6;
        const wire = Buffer.concat(chunks);
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        const body = String(res.headers['content-encoding'] || '').includes('gzip') ? zlib.gunzipSync(wire) : wire;
        resolve({ ttfb, total, wireBytes: wire.length, bodyBytes: body.length, body: body.toString('utf8') });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function measure(label, pathAndQuery) {
  const samples = [];
  for (let i = 0; i < runs; i++) samples.push(await get(pathAndQuery));
  return {
    label,
    ttfb: median(samples.map(s => s.ttfb)),
    total: median(samples.map(s => s.total)),
    wireKB: median(samples.map(s => s.wireBytes)) / 1024,
    bodyKB: median(samples.map(s => s.bodyBytes)) / 1024,
  };
}

function pickRoom() {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join('E:', 'Agent-Room', 'local', 'rooms.db'), { readOnly: true });
  const row = db.prepare('SELECT r.id, r.name, COUNT(m.seq) AS n FROM rooms r LEFT JOIN messages m ON m.room = r.id GROUP BY r.id ORDER BY n DESC LIMIT 1').get();
  db.close();
  return row;
}

async function main() {
  const roomId = process.argv[3] || pickRoom().id;
  const room = encodeURIComponent(roomId);
  const cases = [
    ['방 화면 현재 방식 limit=60&brief=1', `/state?room=${room}&limit=60&logs=0&ctx=0&brief=1`],
    ['limit=100 (예전 방식)', `/state?room=${room}&limit=100&logs=0`],
    ['limit=500', `/state?room=${room}&limit=500&logs=0&ctx=0&brief=1`],
    ['limit=2000', `/state?room=${room}&limit=2000&logs=0&ctx=0&brief=1`],
  ];
  const rows = [];
  for (const [label, q] of cases) rows.push(await measure(label, q));
  // 이전 메시지 한 페이지(before=…)를 가장 긴 응답에서 얻은 가장 오래된 seq 기준으로 잰다.
  const probe = JSON.parse((await get(`/state?room=${room}&limit=60&logs=0&ctx=0&brief=1`)).body);
  const firstSeq = (probe.messages || [])[0]?.seq || 0;
  rows.push(await measure('이전 메시지 before=… limit=60', `/state?room=${room}&before=${firstSeq}&limit=60&logs=0&ctx=0&brief=1`));

  const fmt = n => n.toFixed(1);
  console.log('| 요청 | 첫 바이트(ms) | 전체 수신(ms) | 전송 KB(gzip) | 해제 KB |');
  console.log('|---|---|---|---|---|');
  for (const r of rows) console.log(`| ${r.label} | ${fmt(r.ttfb)} | ${fmt(r.total)} | ${fmt(r.wireKB)} | ${fmt(r.bodyKB)} |`);
  console.log(`\n조건: 방 ${roomId.slice(0, 8)} (메시지 ${(await pickCount(roomId))}건), 각 ${runs}회 중앙값, 순차 요청, gzip 허용, ${new Date().toISOString().slice(0, 10)}.`);
}

async function pickCount(roomId) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join('E:', 'Agent-Room', 'local', 'rooms.db'), { readOnly: true });
  const n = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE room = ?').get(roomId).n;
  db.close();
  return n;
}

main().catch(err => {
  console.error('bench-long-state failed:', err.message);
  process.exitCode = 1;
});

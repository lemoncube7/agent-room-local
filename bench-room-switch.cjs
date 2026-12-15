'use strict';
// 방 이동 성능 실측 (docs/architecture/06-ui-update.md "방 이동 측정").
// 실행 중인 허브에 방 화면이 부르는 /state 요청을 그대로 보내 시간과 크기를 잰다.
// 요청은 한 번에 하나씩 순서대로 보낸다(허브 부담 최소). 창을 띄우지 않는다.
// 실행: node bench-room-switch.cjs [hubJsonPath] [roomCount=4] [runs=5]
// 기본 hubJsonPath = E:/Agent-Room/local/hub.json (설치본 허브의 url·token). 토큰은 출력하지 않는다.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');

const hubJson = process.argv[2] || path.join('E:', 'Agent-Room', 'local', 'hub.json');
const roomCount = Number(process.argv[3] || 4);
const runs = Number(process.argv[4] || 5);

const hub = JSON.parse(fs.readFileSync(hubJson, 'utf8'));
const base = new URL(hub.url);

// 응답을 받아 본문 바이트 수(네트워크로 온 크기)와 해제 후 크기, 걸린 시간을 잰다.
function get(pathAndQuery) {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const req = http.get({
      hostname: base.hostname,
      port: base.port,
      path: pathAndQuery,
      headers: { Authorization: `Bearer ${hub.token}`, 'Accept-Encoding': 'gzip' },
      timeout: 60000,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const wire = Buffer.concat(chunks);
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        const enc = String(res.headers['content-encoding'] || '');
        const body = enc.includes('gzip') ? zlib.gunzipSync(wire) : wire;
        resolve({ ms, wireBytes: wire.length, bodyBytes: body.length, json: JSON.parse(body.toString('utf8')) });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function measure(label, pathAndQuery) {
  const samples = [];
  for (let i = 0; i < runs; i++) samples.push(await get(pathAndQuery));
  return {
    label,
    ms: median(samples.map(s => s.ms)),
    wireKB: median(samples.map(s => s.wireBytes)) / 1024,
    bodyKB: median(samples.map(s => s.bodyBytes)) / 1024,
    last: samples[samples.length - 1].json,
  };
}

async function mainNetwork() {
  const index = await get('/state?limit=1&logs=0&ctx=0&brief=1');
  const rooms = (index.json.rooms || []).filter(r => r && r.id);
  // 메시지가 많은 방을 고르기 위해 방마다 한 번씩 확인해 메시지 수 순으로 정렬한다.
  const sized = [];
  for (const room of rooms) {
    const probe = await get(`/state?room=${encodeURIComponent(room.id)}&limit=100&logs=0`);
    sized.push({ room, count: (probe.json.messages || []).length, hasMore: Boolean(probe.json.hasMoreMessages) });
  }
  sized.sort((a, b) => b.count - a.count);
  // 큰 방, 중간 방, 작은 방이 고르게 들어가도록 간격을 두고 뽑는다.
  const picked = [];
  if (sized.length) {
    const step = Math.max(1, Math.floor((sized.length - 1) / Math.max(1, roomCount - 1)));
    for (let i = 0; i < sized.length && picked.length < roomCount; i += step) picked.push(sized[i]);
  }

  const rows = [];
  for (const { room, count, hasMore } of picked) {
    const idq = `room=${encodeURIComponent(room.id)}`;
    const newWay = await measure('새 방식 limit=60&brief=1', `/state?${idq}&limit=60&logs=0&ctx=0&brief=1`);
    const oldWay = await measure('예전 방식 limit=100', `/state?${idq}&limit=100&logs=0`);
    const oldest = (newWay.last.messages || [])[0]?.seq || 0;
    const older = await get(`/state?${idq}&before=${oldest}&limit=60&logs=0&ctx=0&brief=1`);
    rows.push({
      room: room.name,
      messagesInRoom: count,
      hasMore,
      newWay,
      oldWay,
      olderMs: older.ms,
      olderWireKB: older.wireBytes / 1024,
    });
  }

  const fmt = n => n.toFixed(1);
  console.log(`| 방 | 방 메시지(상위 100) | 방식 | 시간 중앙값(ms) | 전송 크기 중앙값(KB, gzip) | 해제 크기(KB) |`);
  console.log(`|---|---|---|---|---|---|`);
  for (const r of rows) {
    for (const m of [r.newWay, r.oldWay]) {
      console.log(`| ${r.room} | ${r.messagesInRoom}${r.hasMore ? '+' : ''} | ${m.label} | ${fmt(m.ms)} | ${fmt(m.wireKB)} | ${fmt(m.bodyKB)} |`);
    }
    console.log(`| ${r.room} | - | 이전 메시지 before=… limit=60 (1회) | ${fmt(r.olderMs)} | ${fmt(r.olderWireKB)} | - |`);
  }
  console.log(`\n조건: 측정 ${new Date().toISOString().slice(0, 10)}, 각 방식 ${runs}회 중앙값, 순차 요청, 허브 ${hub.url}, gzip 허용.`);
  return { picked };
}

// --draw: 별도 헤드리스 Edge(전용 임시 프로필, 창 숨김)로 허브 화면을 열어 방 전환 시간을 잰다.
// 사용자가 쓰는 앱·창에는 손대지 않는다. 열어 둔 Edge는 끝에 종료하고 임시 프로필은 지운다.
async function drawBench(picked) {
  const { spawn } = require('node:child_process');
  const os = require('node:os');
  const { removeTempRoot } = require('./temp-cleanup.cjs');
  const edge = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe']
    .find(p => fs.existsSync(p));
  if (!edge) throw new Error('Edge 실행 파일을 찾지 못함');
  const port = 9300 + Math.floor(Math.random() * 500);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-bench-edge-'));
  const child = spawn(edge, [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--disable-extensions', '--window-size=1280,900', 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  try {
    let pageWs = null;
    for (let i = 0; i < 100 && !pageWs; i++) {
      await sleep(200);
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        pageWs = list.find(t => t.type === 'page')?.webSocketDebuggerUrl || null;
      } catch { /* 아직 시작 중 */ }
    }
    if (!pageWs) throw new Error('Edge 디버그 포트에 연결하지 못함');
    const ws = new WebSocket(pageWs);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let seq = 0; const waiting = new Map();
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } };
    const send = (method, params = {}) => new Promise(resolve => { const id = ++seq; waiting.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
    const evaluate = async expr => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text || 'evaluate 실패');
      return r.result.result.value;
    };
    await send('Runtime.enable');
    const openHub = async () => {
      await send('Page.navigate', { url: hub.browserUrl });
      // 방 목록과 첫 상태가 그려질 때까지 기다린다(최대 30초).
      for (let i = 0; i < 150; i++) {
        await sleep(200);
        const ready = await evaluate(`typeof switchRoom==='function' && typeof loadingRoom!=='undefined' && typeof selected==='string' && !!snapshot && (snapshot.rooms||[]).length>0 && loadingRoom===''`).catch(() => false);
        if (ready) return;
      }
      throw new Error('화면이 30초 안에 준비되지 않음');
    };
    const out = [];
    for (const { room } of picked) {
      const cold = [];
      for (let k = 0; k < 3; k++) {
        await openHub();
        // 처음 여는 방: 전환 호출 뒤 방 대화가 실제로 채워질 때까지(loadingRoom 해제) 걸린 시간을 잰다.
        const v = await evaluate(`(async()=>{
          const other=(snapshot.rooms||[]).find(r=>r.id!==${JSON.stringify(room.id)});
          if(other&&selected!==other.id){switchRoom(other.id);await new Promise(r=>setTimeout(r,800));}
          const t0=performance.now(); switchRoom(${JSON.stringify(room.id)});
          await new Promise(r=>requestAnimationFrame(()=>setTimeout(r,0)));
          const frame=performance.now()-t0;
          while(loadingRoom===${JSON.stringify(room.id)}&&performance.now()-t0<15000)await new Promise(r=>setTimeout(r,20));
          return {frame, loaded: performance.now()-t0};
        })()`);
        cold.push(v);
      }
      // 이미 연 방으로 되돌아가기: 스냅샷 캐시가 있으므로 전환 호출과 다음 화면 그리기 시간만 잰다.
      await openHub();
      const warm = [];
      for (let k = 0; k < runs; k++) {
        const v = await evaluate(`(async()=>{
          const other=(snapshot.rooms||[]).find(r=>r.id!==${JSON.stringify(room.id)});
          if(other){switchRoom(other.id);await new Promise(r=>requestAnimationFrame(()=>setTimeout(r,0)));}
          const t0=performance.now(); const js0=performance.now(); switchRoom(${JSON.stringify(room.id)}); const js=performance.now()-js0;
          await new Promise(r=>requestAnimationFrame(()=>setTimeout(r,0)));
          return {js, frame: performance.now()-t0};
        })()`);
        warm.push(v);
      }
      out.push({
        room: room.name,
        coldLoaded: median(cold.map(v => v.loaded)),
        coldFrame: median(cold.map(v => v.frame)),
        warmJs: median(warm.map(v => v.js)),
        warmFrame: median(warm.map(v => v.frame)),
      });
    }
    ws.close();
    return out;
  } finally {
    child.kill();
    await sleep(500);
    removeTempRoot(profile);
  }
}

async function main() {
  const result = await mainNetwork();
  if (process.argv.includes('--draw')) {
    const picked = result.picked;
    const draw = await drawBench(picked);
    console.log('\n| 방 | 처음 열 때 전환→화면 그림(ms) | 처음 열 때 대화 채워짐(ms) | 되돌아갈 때 전환 JS(ms) | 되돌아갈 때 그림(ms) |');
    console.log('|---|---|---|---|---|');
    for (const d of draw) console.log(`| ${d.room} | ${d.coldFrame.toFixed(1)} | ${d.coldLoaded.toFixed(1)} | ${d.warmJs.toFixed(1)} | ${d.warmFrame.toFixed(1)} |`);
    console.log(`\n그리기 조건: 헤드리스 Edge(창 숨김, 임시 프로필), 처음 열기 ${3}회·되돌아가기 ${runs}회 중앙값, 1280x900.`);
  }
}

main().catch(err => {
  console.error('bench-room-switch failed:', err.message);
  process.exitCode = 1;
});

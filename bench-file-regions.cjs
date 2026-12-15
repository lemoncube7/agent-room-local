'use strict';
// 대형 파일 영역 실측 (#139, 읽기 전용). hub.cjs와 index.html 스크립트를 최상위 선언 단위로 나누고,
// 이름 키워드로 영역을 대략 나눠 줄 수·바이트를 잰다. 분리 위험(소스 문자열을 읽는 시험, release.ps1 $files 목록)도 센다.
// 영역 분류는 이름 기준의 근사치다. 실행: node bench-file-regions.cjs
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

// 위에서부터 처음 맞는 영역이 쓰인다.
const DOMAINS = [
  ['원격·공유·동기화', /remote|share|shared|relay|tunnel|site|direct|sync|outbox|replica|tls|cloudflare/i],
  ['한도·캐스케이드', /quota|limit|cascade|cooldown|usage|pool|resume|reset/i],
  ['승인·권한', /approv|permission|rule|allow|deny|policy/i],
  ['회의·조율·판정', /meeting|coord|judg|rank|plan|followup|cross|review|stall|diagnos|supervis|opinion|relay_root/i],
  ['작업 단위·위임·기록', /unit|handoff|task|job|delegat|work|checklist|arch|decision|record|insight|efficiency/i],
  ['업데이트·설치', /update|install|release|version|launch/i],
  ['에이전트·CLI 세션', /cli|session|agent|member|model|codex|claude|agy|provider|host|turn|prompt/i],
  ['방·메시지·화면', /room|message|setting|project|render|dialog|panel|card|ui|screen|state|question/i],
  ['DB·공통', /db|sql|migrat|store|log|file|path|util|parse|json|text/i],
];

function domainOf(name) {
  for (const [label, re] of DOMAINS) if (re.test(name)) return label;
  return '기타';
}

// 최상위 선언 시작 줄을 찾는다. 들여쓰기 없는 function/const/let만.
function declarations(text, fromLine = 0, toLine = Infinity) {
  const lines = text.split('\n');
  const out = [];
  lines.forEach((line, i) => {
    if (i < fromLine || i >= toLine) return;
    const m = line.match(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|^(?:const|let)\s+([A-Za-z_$][\w$]*)/);
    if (m) out.push({ name: m[1] || m[2], line: i });
  });
  return { lines, out };
}

function analyze(label, text, fromLine, toLine) {
  const { lines, out } = declarations(text, fromLine, toLine);
  const end = toLine === Infinity ? lines.length : toLine;
  const sums = new Map();
  const biggest = [];
  out.forEach((d, idx) => {
    const next = idx + 1 < out.length ? out[idx + 1].line : end;
    const chunk = lines.slice(d.line, next).join('\n');
    const dom = domainOf(d.name);
    const s = sums.get(dom) || { lines: 0, bytes: 0, count: 0 };
    s.lines += next - d.line;
    s.bytes += Buffer.byteLength(chunk, 'utf8');
    s.count += 1;
    sums.set(dom, s);
    biggest.push({ name: d.name, lines: next - d.line, bytes: Buffer.byteLength(chunk, 'utf8') });
  });
  biggest.sort((a, b) => b.bytes - a.bytes);
  return { label, totalLines: end - fromLine, sums, biggest: biggest.slice(0, 6), decls: out.length };
}

function report(res) {
  console.log(`\n### ${res.label} — 줄 ${res.totalLines}, 최상위 선언 ${res.decls}개`);
  console.log('| 영역(이름 기준 근사) | 선언 수 | 줄 | KB |');
  console.log('|---|---|---|---|');
  const rows = [...res.sums.entries()].sort((a, b) => b[1].bytes - a[1].bytes);
  for (const [dom, s] of rows) console.log(`| ${dom} | ${s.count} | ${s.lines} | ${(s.bytes / 1024).toFixed(1)} |`);
  console.log('큰 선언 상위 6:');
  for (const b of res.biggest) console.log(`- \`${b.name}\` ${b.lines}줄, ${(b.bytes / 1024).toFixed(1)} KB`);
}

function scriptRange(html) {
  // 가장 긴 인라인 <script> 블록(화면 로직)을 대상으로 한다.
  const lines = html.split('\n');
  let best = { from: 0, to: 0 };
  let open = -1;
  lines.forEach((l, i) => {
    if (/<script(\s|>)/.test(l) && !/src=/.test(l) && open < 0) open = i + 1;
    if (/<\/script>/.test(l) && open >= 0) {
      if (i - open > best.to - best.from) best = { from: open, to: i };
      open = -1;
    }
  });
  return best;
}

function countRefs(file) {
  const testFiles = fs.readdirSync(root).filter(f => /-test\.(cjs|mjs)$/.test(f));
  const pattern = new RegExp(`['"\`]${file.replace('.', '\\.')}['"\`]`);
  return testFiles.filter(f => pattern.test(read(f))).length;
}

function releaseListed(file) {
  const ps = read('scripts/release.ps1');
  return ps.includes(`'${file}'`) || ps.includes(`"${file}"`);
}

const hub = read('hub.cjs');
const html = read('index.html');
const range = scriptRange(html);
report(analyze('hub.cjs', hub, 0, Infinity));
report(analyze(`index.html 인라인 화면 스크립트 (${range.from + 1}–${range.to + 1}줄)`, html.split('\n').slice(range.from, range.to).join('\n'), 0, Infinity));

console.log('\n### 분리 위험 (파일별)');
console.log('| 파일 | 소스 문자열을 읽는 시험 수 | release.ps1 목록에 있음 |');
console.log('|---|---|---|');
for (const f of ['hub.cjs', 'index.html', 'work-insights.cjs', 'meeting-scope.cjs', 'git-guard.cjs', 'limits.cjs', 'managed-codex.cjs']) {
  const listed = fs.existsSync(path.join(root, f)) ? (releaseListed(f) ? '예' : '아니오') : '파일 없음';
  console.log(`| ${f} | ${fs.existsSync(path.join(root, f)) ? countRefs(f) : '-'} | ${listed} |`);
}

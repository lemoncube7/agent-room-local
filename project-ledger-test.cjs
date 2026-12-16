'use strict';
// Independent verification suite for project-ledger.cjs (#8211):
// Tests real 17-plan parsing + #8048/#8155/#8199/#141 linkage, git tag & Release-commit version detection,
// no-false-done & linked/estimated/unknown separation, M:N project_links, strict room & private-DM isolation,
// short vs long horizon, all 6 filters + itemId detail, and <1000ms performance on a 7,500-message room.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { removeTempRoot } = require('./temp-cleanup.cjs');
const {
  buildProjectStatus,
  formatCompactProjectStatus,
  createProjectLinksTable,
  linkEntities,
  clearLedgerCache,
  compareSemver
} = require('./project-ledger.cjs');

function createSchema(db) {
  db.exec(`
    CREATE TABLE rooms(id TEXT PRIMARY KEY, name TEXT, project_horizon TEXT);
    CREATE TABLE members(id TEXT PRIMARY KEY, room TEXT, name TEXT, state TEXT);
    CREATE TABLE messages(seq INTEGER PRIMARY KEY, room TEXT, author TEXT, body TEXT, created TEXT, recipient TEXT, retracted INTEGER DEFAULT 0, relay_root INTEGER);
    CREATE TABLE work_units(seq INTEGER PRIMARY KEY, room TEXT, kind TEXT, checklist TEXT, closing TEXT, closed_at TEXT, created TEXT, review TEXT);
    CREATE TABLE handoff_tasks(id INTEGER PRIMARY KEY, room TEXT, title TEXT, status TEXT, owner TEXT, verifier TEXT, files TEXT, done_when TEXT, job_seq INTEGER, next TEXT, updated TEXT);
    CREATE TABLE agent_questions(id TEXT PRIMARY KEY, room TEXT, member TEXT, question TEXT, created TEXT, answered TEXT);
    CREATE TABLE arch_notes(id INTEGER PRIMARY KEY AUTOINCREMENT, unit INTEGER, room TEXT, member TEXT, area TEXT, title TEXT, files TEXT, doc TEXT, created TEXT);
    CREATE TABLE deliveries(seq INTEGER, member TEXT, state TEXT, priority INTEGER);
    CREATE TABLE verification_cache(id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT, commit_sha TEXT, test_cmd TEXT, test_file TEXT, exit_code INTEGER, pass_marker TEXT, at TEXT);
  `);
}

// 1. Semver helper sanity
assert.equal(compareSemver('1.0.147', '1.0.148') < 0, true);
assert.equal(compareSemver('v1.0.147', '1.0.147'), 0);
assert.equal(compareSemver('1.0.148', '1.0.147') > 0, true);

// 배포 묶음(release.ps1 시험 폴더)에는 git 기록과 계획 문서가 없다. 실제 저장소 검사는 개발 저장소에서만 돈다.
if(!require('node:fs').existsSync(require('node:path').join(__dirname,'.git'))||!require('node:fs').existsSync(require('node:path').join(__dirname,'docs','improvement-priorities.md'))){console.log('Passed: project-ledger (package folder: real-repo plan checks skipped, no git history or plan docs)');process.exit(0);}
// 2. Real-repo 17 plans + #8048 + #8155 + #8199 + #141 + room isolation + private DM guard
const db = new DatabaseSync(':memory:');
createSchema(db);
const now = new Date().toISOString();
const roomA = 'room-a';
const roomB = 'room-b';
db.prepare('INSERT INTO rooms VALUES(?,?,?)').run(roomA, '에이전트룸 개발', 'long');
db.prepare('INSERT INTO rooms VALUES(?,?,?)').run(roomB, '비밀 방', 'long');
db.prepare('INSERT INTO members VALUES(?,?,?,?)').run('m-neon', roomA, '네온 4', 'approved');
db.prepare('INSERT INTO members VALUES(?,?,?,?)').run('m-opus', roomA, '오퍼스 5.5', 'approved');
db.prepare('INSERT INTO members VALUES(?,?,?,?)').run('m-sonnet', roomA, '소네트 5.5', 'approved');
db.prepare('INSERT INTO members VALUES(?,?,?,?)').run('m-astra', roomA, '아스트라 6.3', 'approved');
db.prepare('INSERT INTO members VALUES(?,?,?,?)').run('m-secret', roomB, '비밀요원', 'approved');

// Seed room A messages & work_units mirroring real #8048, #8155, #8199
const addUnit = (room, seq, body, checklist, closing, closedAt, review = null) => {
  db.prepare('INSERT INTO messages(seq,room,author,body,created,recipient,retracted) VALUES(?,?,?,?,?,NULL,0)').run(seq, room, 'human:' + room, body, now);
  db.prepare('INSERT INTO work_units(seq,room,kind,checklist,closing,closed_at,created,review) VALUES(?,?,?,?,?,?,?,?)')
    .run(seq, room, 'task', JSON.stringify(checklist), closing, closedAt, now, review ? JSON.stringify(review) : null);
};

addUnit(roomA, 8048, '개선 계획 17건 6단계 실행', [
  { text: '실행 1: 감독·결정 담당 분리와 호출·위임 구분(2·11)', state: 'done', owner: 'm-neon', evidence: '970ea97·264df36 role-separation-test 통과' },
  { text: '실행 2: 종료 검증 일치·중단 진단·영향별 교차 검토(1·2·8)', state: 'done', owner: 'm-neon', evidence: '5d8157f·dfd6a88 work-integrity-test 통과' },
  { text: '실행 3: 공동 편집·Git 커밋 범위 보호(5)', state: 'done', owner: 'm-neon', evidence: 'f9a6088·ca57d17 git-guard-test 통과' },
  { text: '실행 4: 단기·장기 선택·ARCHITECTURE.md 경로 통일·결정 이력(3·7·10)', state: 'done', owner: 'm-neon', evidence: '3c40345 project-horizon-arch-test 통과' },
  { text: '실행 5: 컨텍스트 절약·모델 성과·개입·추천(6·14)', state: 'done', owner: 'm-neon', evidence: 'c42fe94·f9a3575 context-efficiency-test·model-stats-test 통과' },
  { text: '실행 6: 자동 배정·회의 독립 의견·원격 복귀·성능·다중 PC·코드 분리 재검토(4·9·12·13·15·16·17)', state: 'unverified', owner: 'm-neon', evidence: 'bf1d140(회의 독립 의견, meeting-participants-test 통과), 86fa727(미응답 자동 배정, assignment-recheck-test 통과), 4b42ab8(긴 대화 성능·대형 파일 분리 재평가). 실물 휴대폰 및 두 번째 PC 다중 PC 협업은 실제 기기 부재로 확인 못 함' }
], '1~6단계 완료 및 v1.0.146~v1.0.147 배포 확인', now, { state: 'passed', reviewerName: '오퍼스 5.5', author: 'm-neon' });

addUnit(roomA, 8155, '아스트라. 그렇게 진행해봐. 야간 사용량 최적화 6건', [
  { text: '계측: 캐시 생성·도구별 기여도', state: 'done', owner: 'm-neon', evidence: '06a1f10 usage-instrumentation-test 통과' },
  { text: '배정: 한도·초기화 기반 자동 배정', state: 'done', owner: 'm-neon', evidence: 'dd2aa17 usage-budget-test 통과' },
  { text: '최적화: 로그·중복 지침 줄이기', state: 'done', owner: 'm-neon', evidence: '2719fd5 prompt-optimization-test 통과' },
  { text: '세션: 캐시 보존·교체 비용 안내', state: 'done', owner: 'm-sonnet', evidence: 'cc60da5 session-rotate-test 통과' },
  { text: '검증 효율·작업 유형별 모델 효율·개입·추천', state: 'done', owner: 'm-neon', evidence: '23c99a1·26907f5 verify-cache-test 통과' },
  { text: '통합: 배포 및 설치 확인', state: 'open', owner: 'm-opus', evidence: '' }
], null, null, null);

addUnit(roomA, 8199, '오퍼스, 왜 자동순위모델이 직전 에이전트를 무시하는거지?', [
  { text: '코딩: 지명 없고 맥락 약하면 직전 화자 유지', state: 'done', owner: 'm-opus', evidence: '97b78de judge-ephemeral-test 통과' }
], '원인 조사 및 97b78de 수정 완료', now, { state: 'no_verdict', reviewerName: '네온 4', author: 'm-opus' });

// Seed #8000 (decision-recording item + unrelated 1.0.145 commits) and #8072 (umbrella stage-6 unit with no_verdict)
// to verify their commits/no_verdict/unverified NEVER spill onto p13 or other plans!
addUnit(roomA, 8000, '질문 UI, 주기적 업데이트, 세션 승인, 결정 기록', [
  { text: '결정 반영: 회의 독립 의견 후 이견 토론, 방 생성 시 단기/장기 선택, 중단 진단', state: 'done', owner: 'm-opus', evidence: 'd2f142d 08-decisions.md 기록' },
  { text: '세션 승인 보완 검증', state: 'done', owner: 'm-neon', evidence: '2b68872·af5c380 session-rotate-test 통과' },
  { text: '질문 임의 발췌 제거, 폰 경로 확인', state: 'unverified', owner: 'm-opus', evidence: 'd2f142d. 실물 휴대폰 확인 못 함' }
], 'd2f142d·2b68872·af5c380 v1.0.145 완료', now, { state: 'passed', reviewerName: '오퍼스 5.5', author: 'm-neon' });

addUnit(roomA, 8072, '네가 반중력계가 하던거 받아라.', [
  { text: '실행 6: AI 자동 배정 결과 확인·회의 독립 의견, 원격 복귀·UI·성능·다중 PC 검증과 코드 분리 재평가', state: 'unverified', owner: 'm-opus', evidence: 'bf1d140(회의 독립 의견), 86fa727(미응답 자동 배정), 4b42ab8(긴 대화 성능·분리 재평가). 실물 휴대폰·두 번째 PC 확인 못 함' }
], 'bf1d140·86fa727·4b42ab8 완료', now, { state: 'no_verdict', reviewerName: '네온 4', author: 'm-opus' });

// Open handoff task #143 under #8155, and completed #141 (cross-review tag fallback)
db.prepare('INSERT INTO handoff_tasks VALUES(?,?,?,?,?,?,?,?,?,?,?)')
  .run(141, roomA, '교차 검토 판정 대체 태그 [[REVIEW:]] 구현', 'done', 'm-sonnet', 'm-opus', 'hub.cjs', 'cross-review-test 통과', 7832, '', now);
db.prepare('INSERT INTO handoff_tasks VALUES(?,?,?,?,?,?,?,?,?,?,?)')
  .run(143, roomA, 'v1.0.148 배포 멈춤 원인 수정', 'open', 'm-sonnet', 'm-opus', 'scripts/release.ps1', 'PreflightOnly 통과', 8155, '', now);

// Private DM in Room A (must NEVER appear in sources.requests)
db.prepare('INSERT INTO messages(seq,room,author,body,created,recipient,retracted) VALUES(?,?,?,?,?,?,0)')
  .run(9901, roomA, 'human:' + roomA, '비밀 개인 메시지 SECRET_DM_TOKEN', now, 'm-neon');

// Secret Room B data (must NEVER leak into Room A!)
addUnit(roomB, 9950, 'SECRET_ROOM_B_PROJECT 작업 종료와 체크리스트 일치', [
  { text: 'SECRET_B_ITEM (1)', state: 'open', owner: 'm-secret', evidence: '' }
], 'SECRET_B_CLOSING', null);
db.prepare('INSERT INTO handoff_tasks VALUES(?,?,?,?,?,?,?,?,?,?,?)')
  .run(999, roomB, 'SECRET_ROOM_B_TASK', 'open', 'm-secret', null, 'secret.cjs', '', 9950, '', now);
db.prepare('INSERT INTO agent_questions VALUES(?,?,?,?,?,NULL)')
  .run('q-secret-b', roomB, 'm-secret', 'SECRET_B_QUESTION?', now);

// Explicit M:N project_links: link p1 -> unit 8048 and p2 -> unit 8048
createProjectLinksTable(db);
linkEntities(db, { room: roomA, sourceType: 'plan', sourceId: 'p1', targetType: 'unit', targetId: '8048', evidence: 'explicit M:N test' });
linkEntities(db, { room: roomB, sourceType: 'plan', sourceId: 'p1', targetType: 'unit', targetId: '9950', evidence: 'room B secret link' });

const status147 = buildProjectStatus({ db, repoRoot: __dirname, room: roomA, installedVersion: '1.0.147' });
assert.ok(status147.summary.plans >= 17, 'must include all 17 plans');
assert.equal(status147.summary.installedVersion, '1.0.147');
assert.equal(status147.summary.devVersion, fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim());

const byId = id => status147.items.find(i => i.id === id);
// Installed plans in v1.0.146 <= 1.0.147 -> done + linked
for (const pid of ['p1', 'p3', 'p5', 'p7', 'p10', 'p11']) {
  const it = byId(pid);
  assert.ok(it, `${pid} must exist`);
  assert.equal(it.state, 'done', `${pid} should be done on 1.0.147, got ${it.state}`);
  assert.equal(it.confidence, 'linked', `${pid} should be linked`);
  assert.equal(it.firstVersion, '1.0.146', `${pid} firstVersion should be 1.0.146, got ${it.firstVersion}`);
  assert.deepEqual(it.sources.plan, { doc: 'docs/improvement-priorities.md', anchor: pid });
}
// Unverified real-device plans -> unverified (NEVER done!)
for (const pid of ['p9', 'p16']) {
  const it = byId(pid);
  assert.ok(it, `${pid} must exist`);
  assert.equal(it.state, 'unverified', `${pid} must stay unverified without real device check, got ${it.state}`);
}
// #p13 (회의 독립 의견): must link ONLY bf1d140 (NO 86fa727/4b42ab8/d2f142d/2b68872 leak!), firstVersion 1.0.147, done, needsUser []
const p13 = byId('p13');
assert.ok(p13, 'p13 must exist');
assert.deepEqual(p13.sources.commits, ['bf1d140'], `p13 must ONLY have direct commit bf1d140, got ${JSON.stringify(p13.sources.commits)}`);
assert.equal(p13.firstVersion, '1.0.147', `p13 firstVersion must be 1.0.147, got ${p13.firstVersion}`);
assert.equal(p13.state, 'done', `p13 must be done (not polluted by #8072 unverified), got ${p13.state}`);
assert.equal(p13.confidence, 'linked');
assert.deepEqual(p13.needsUser, [], `p13 must have empty needsUser, got ${JSON.stringify(p13.needsUser)}`);

// #p8 has #141 commit b501f7b (1.0.148 > 1.0.147) -> pending_deploy!
assert.equal(byId('p8').state, 'pending_deploy', 'p8 with #141 b501f7b ahead of 1.0.147 must be pending_deploy');
// #p6 has #8155 item 4 commit 2719fd5 (context-clip.cjs, 1.0.148 > 1.0.147) -> pending_deploy!
assert.equal(byId('p6').state, 'pending_deploy', 'p6 with 2719fd5 ahead of 1.0.147 must be pending_deploy');
// #p15 has ONLY 4b42ab8 (1.0.147) -> done (not polluted by #8072!)
assert.deepEqual(byId('p15').sources.commits, ['4b42ab8']);
assert.equal(byId('p15').state, 'done');
// #8155 has open #143 task -> in_progress
assert.equal(byId('unit-8155').state, 'in_progress', '#8155 with open task #143 must be in_progress');
// #8199 has 97b78de (1.0.148 > 1.0.147) + no_verdict -> pending_deploy + needsUser!
assert.equal(byId('unit-8199').state, 'pending_deploy', '#8199 ahead of 1.0.147 must be pending_deploy');
assert.ok(byId('unit-8199').needsUser.some(s => s.includes('판정 없음')), '#8199 no_verdict must surface in needsUser');

// Deduplicated needsUser: #8072 no_verdict must NOT be duplicated across p4/p13/p14/p15/p16!
assert.equal(byId('p4').needsUser.length, 0);
assert.equal(byId('p14').needsUser.length, 0);
assert.ok(byId('unit-8072').needsUser.some(s => s.includes('#8072 교차 검토 판정 없음')));
assert.ok(status147.summary.needsUser <= 8, `deduplicated needsUser must stay compact, got ${status147.summary.needsUser}`);

// Close #143 -> now #8155 has only deploy item open + ahead commits -> pending_deploy!
db.prepare("UPDATE handoff_tasks SET status='done' WHERE id=143").run();
const status147After143 = buildProjectStatus({ db, repoRoot: __dirname, room: roomA, installedVersion: '1.0.147' });
assert.equal(status147After143.items.find(i => i.id === 'unit-8155').state, 'pending_deploy', '#8155 after #143 done should be pending_deploy on 1.0.147');

// Once installedVersion is 1.0.148 -> p6 and p8 flip from pending_deploy to done!
const status148 = buildProjectStatus({ db, repoRoot: __dirname, room: roomA, installedVersion: '1.0.148' });
assert.equal(status148.items.find(i => i.id === 'p6').state, 'done', 'p6 becomes done once 1.0.148 is installed');
assert.equal(status148.items.find(i => i.id === 'p8').state, 'done', 'p8 becomes done once 1.0.148 is installed');

// Room isolation & private DM check
const serializedA = JSON.stringify(status147);
assert.ok(!serializedA.includes('SECRET_ROOM_B'), 'Room B units/tasks must NEVER leak into Room A');
assert.ok(!serializedA.includes('9950'), 'Room B seq 9950 must NEVER leak into Room A');
assert.ok(!serializedA.includes('SECRET_DM_TOKEN') && !serializedA.includes('9901'), 'private DM must NEVER appear in room ledger');

// Filters & itemId detail
const pendingOnly = buildProjectStatus({ db, repoRoot: __dirname, room: roomA, installedVersion: '1.0.147', filter: 'pending_deploy' });
assert.ok(pendingOnly.items.length >= 2 && pendingOnly.items.every(i => i.state === 'pending_deploy'));
const doneOnly = buildProjectStatus({ db, repoRoot: __dirname, room: roomA, installedVersion: '1.0.147', filter: 'done' });
assert.ok(doneOnly.items.length >= 6 && doneOnly.items.every(i => i.state === 'done'));
const remainingOnly = buildProjectStatus({ db, repoRoot: __dirname, room: roomA, installedVersion: '1.0.147', filter: 'remaining' });
assert.ok(remainingOnly.items.every(i => i.state !== 'done'));
const needsUserOnly = buildProjectStatus({ db, repoRoot: __dirname, room: roomA, installedVersion: '1.0.147', filter: 'needs_user' });
assert.ok(needsUserOnly.items.some(i => i.id === 'unit-8199') && needsUserOnly.items.some(i => i.id === 'p9'));

const detailRes = buildProjectStatus({ db, repoRoot: __dirname, room: roomA, installedVersion: '1.0.147', itemId: 'p1' });
assert.equal(detailRes.items.length, 1);
assert.equal(detailRes.detail.id, 'p1');
assert.ok(detailRes.detail.commits.some(c => c.sha === '5d8157f' && c.version === '1.0.146'));
assert.ok(detailRes.detail.units.some(u => u.seq === 8048));
const compactText = formatCompactProjectStatus(status147);
assert.ok(compactText.includes('설치 1.0.147') && compactText.includes('[p1]'));

// 3. Short-term horizon room omits 17-plan doc list and tracks only its own units
const roomShort = 'room-short';
db.prepare('INSERT INTO rooms VALUES(?,?,?)').run(roomShort, '단기 조사 방', 'short');
addUnit(roomShort, 500, '단기 버그 확인', [{ text: '조사: 로그 확인', state: 'open', evidence: '' }], null, null);
const shortStatus = buildProjectStatus({ db, repoRoot: __dirname, room: roomShort, installedVersion: '1.0.147' });
assert.equal(shortStatus.summary.horizon, 'short');
assert.equal(shortStatus.items.some(i => i.id === 'p1'), false, 'short-term room must not load 17 long-term plans');
assert.equal(shortStatus.items.length, 1);
assert.equal(shortStatus.items[0].id, 'unit-500');

// 4. Temp git repo: git tag --contains + no-false-done (unknown & estimated)
const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-ledger-'));
try {
  fs.mkdirSync(path.join(tmpRepo, 'docs', 'architecture'), { recursive: true });
  fs.writeFileSync(path.join(tmpRepo, 'VERSION'), '1.0.2\n');
  fs.writeFileSync(path.join(tmpRepo, 'docs', 'improvement-priorities.md'), [
    '# 계획',
    '<a id="p1"></a>',
    '### 1. 알파 기능 구현',
    '**내용과 이유** 알파 기능',
    '<a id="p2"></a>',
    '### 2. 베타 미배포 기능',
    '**내용과 이유** 베타 기능',
    '<a id="p3"></a>',
    '### 3. 감마 미착수 기능',
    '**내용과 이유** 아직 아무 작업 없음'
  ].join('\n'));
  fs.writeFileSync(path.join(tmpRepo, 'docs', 'architecture', '08-decisions.md'), '# 결정\n## 방향성\n## 예정\n');
  const git = (...args) => execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('add', '.');
  git('commit', '-qm', 'feat: alpha feature (#10)');
  const shaAlpha = git('rev-parse', '--short=7', 'HEAD');
  git('tag', 'v1.0.1');
  fs.writeFileSync(path.join(tmpRepo, 'beta.txt'), 'beta');
  git('add', '.');
  git('commit', '-qm', 'feat: beta pending feature (#20)');
  const shaBeta = git('rev-parse', '--short=7', 'HEAD');

  const db2 = new DatabaseSync(':memory:');
  createSchema(db2);
  db2.prepare('INSERT INTO rooms VALUES(?,?,?)').run('r1', 'temp', 'long');
  const addUnit2 = (room, seq, body, checklist, closing, closedAt) => {
    db2.prepare('INSERT INTO messages(seq,room,author,body,created,recipient,retracted) VALUES(?,?,?,?,?,NULL,0)').run(seq, room, 'human:' + room, body, now);
    db2.prepare('INSERT INTO work_units(seq,room,kind,checklist,closing,closed_at,created,review) VALUES(?,?,?,?,?,?,?,NULL)')
      .run(seq, room, 'task', JSON.stringify(checklist), closing, closedAt, now);
  };
  addUnit2('r1', 10, '알파 기능 구현 (1)', [{ text: '알파(1)', state: 'done', evidence: shaAlpha + ' ok' }], shaAlpha, now);
  addUnit2('r1', 20, '베타 미배포 기능 (2)', [{ text: '베타(2)', state: 'done', evidence: shaBeta + ' ok' }], shaBeta, now);

  clearLedgerCache();
  const rTmp = buildProjectStatus({ db: db2, repoRoot: tmpRepo, room: 'r1', installedVersion: '1.0.1' });
  const p1 = rTmp.items.find(i => i.id === 'p1');
  const p2 = rTmp.items.find(i => i.id === 'p2');
  const p3 = rTmp.items.find(i => i.id === 'p3');
  assert.equal(p1.state, 'done', 'tagged v1.0.1 commit with installed 1.0.1 must be done');
  assert.equal(p1.firstVersion, '1.0.1');
  assert.equal(p2.state, 'pending_deploy', 'commit ahead of v1.0.1 tag must be pending_deploy');
  assert.equal(p2.devVersion, '1.0.2');
  assert.equal(p3.state, 'not_started', 'unlinked plan must NEVER be marked done');
  assert.equal(p3.confidence, 'unknown', 'unlinked plan must be unknown confidence');
  // 4b. Multi-plan umbrella unit MUST NOT spill commits or versions across unrelated plans!
  fs.writeFileSync(path.join(tmpRepo, 'docs', 'improvement-priorities.md'), [
    '# 계획',
    '<a id="p1"></a>',
    '### 1. 알파 기능 구현',
    '**내용과 이유** 알파 기능',
    '<a id="p2"></a>',
    '### 2. 베타 미배포 기능',
    '**내용과 이유** 베타 기능',
    '<a id="p3"></a>',
    '### 3. 감마 미착수 기능',
    '**내용과 이유** 아직 아무 작업 없음',
    '<a id="p4"></a>',
    '### 4. 델타 독립 기능',
    '**내용과 이유** 델타 기능'
  ].join('\n'));
  fs.writeFileSync(path.join(tmpRepo, 'delta.txt'), 'delta');
  git('add', '.');
  git('commit', '-qm', 'feat: 델타 독립 기능 추가');
  const shaDelta = git('rev-parse', '--short=7', 'HEAD');
  const db3 = new DatabaseSync(':memory:');
  createSchema(db3);
  db3.prepare('INSERT INTO rooms VALUES(?,?,?)').run('r3', 'umbrella', 'long');
  db3.prepare('INSERT INTO messages(seq,room,author,body,created,recipient,retracted) VALUES(?,?,?,?,?,NULL,0)')
    .run(30, 'r3', 'human:r3', '알파·베타·감마·델타 묶음 작업', now);
  db3.prepare('INSERT INTO work_units(seq,room,kind,checklist,closing,closed_at,created,review) VALUES(?,?,?,?,?,?,?,?)')
    .run(30, 'r3', 'task', JSON.stringify([
      { text: '묶음 실행: 알파·베타·델타(1·2·3·4)', state: 'done', evidence: `${shaAlpha}(알파 기능), ${shaBeta}(베타 기능), ${shaDelta}(델타 독립)` }
    ]), `${shaAlpha} ${shaBeta} ${shaDelta}`, now, now, JSON.stringify({ state: 'no_verdict', reviewerName: '검토자' }));
  clearLedgerCache();
  const rUmb = buildProjectStatus({ db: db3, repoRoot: tmpRepo, room: 'r3', installedVersion: '1.0.1' });
  const uP1 = rUmb.items.find(i => i.id === 'p1');
  const uP2 = rUmb.items.find(i => i.id === 'p2');
  const uP4 = rUmb.items.find(i => i.id === 'p4');
  assert.deepEqual(uP1.sources.commits, [shaAlpha], 'umbrella unit must keep ONLY shaAlpha on p1');
  assert.equal(uP1.firstVersion, '1.0.1');
  assert.equal(uP1.state, 'done', 'p1 must NOT turn pending_deploy from sibling shaBeta/shaDelta');
  assert.deepEqual(uP2.sources.commits, [shaBeta], 'umbrella unit must keep ONLY shaBeta on p2');
  assert.equal(uP2.state, 'pending_deploy');
  assert.deepEqual(uP4.sources.commits, [shaDelta], 'umbrella unit must keep ONLY shaDelta on p4');
  assert.ok((uP1.sources.estimatedCommits || []).includes(shaBeta), 'sibling commits go to estimatedCommits, excluded from state/firstVersion');
  db3.close();
  db2.close();
} finally {
  removeTempRoot(tmpRepo);
}

// 5. Performance benchmark: 7,500+ messages in SQLite must complete well under 1000ms
const perfDb = new DatabaseSync(':memory:');
createSchema(perfDb);
perfDb.prepare('INSERT INTO rooms VALUES(?,?,?)').run('r-perf', '대규모 방', 'long');
perfDb.exec('BEGIN');
const insMsg = perfDb.prepare('INSERT INTO messages(seq,room,author,body,created,recipient,retracted) VALUES(?,?,?,?,?,NULL,0)');
for (let i = 1; i <= 7500; i++) {
  insMsg.run(i, 'r-perf', 'human:r-perf', `메시지 ${i} 일반 대화 내용입니다`, now);
}
perfDb.exec('COMMIT');
perfDb.prepare('INSERT INTO work_units(seq,room,kind,checklist,closing,closed_at,created,review) VALUES(?,?,?,?,?,?,?,NULL)')
  .run(7490, 'r-perf', 'task', JSON.stringify([{ text: '실행 1(1·2)', state: 'done', evidence: '5d8157f ok' }]), '5d8157f', now, now);

clearLedgerCache();
const tCold0 = performance.now();
const perfResCold = buildProjectStatus({ db: perfDb, repoRoot: __dirname, room: 'r-perf', installedVersion: '1.0.147' });
const coldMs = performance.now() - tCold0;
const tWarm0 = performance.now();
const perfResWarm = buildProjectStatus({ db: perfDb, repoRoot: __dirname, room: 'r-perf', installedVersion: '1.0.147' });
const warmMs = performance.now() - tWarm0;
assert.ok(perfResCold.summary.plans >= 17 && perfResWarm.summary.plans >= 17);
assert.ok(coldMs < 1000, `7,500-msg cold query must finish under 1000ms, got ${Math.round(coldMs)}ms`);
assert.ok(warmMs < 250, `7,500-msg cached query must finish under 250ms, got ${Math.round(warmMs)}ms`);
perfDb.close();
db.close();

console.log(`Passed: project-ledger (17 plans + #8048/#8155/#8199/#141, git tag/release version, M:N links, room/DM isolation, no-false-done, short/long horizon, 7500-msg perf cold=${Math.round(coldMs)}ms warm=${Math.round(warmMs)}ms).`);

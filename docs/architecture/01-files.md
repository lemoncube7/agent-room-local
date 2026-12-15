# 핵심 파일 맵

| 파일 | 역할 |
|---|---|
| `hub.cjs` | 로컬 허브 HTTP/WS 서버(기본 `127.0.0.1:4317`, 포트가 막혀 있으면 다른 포트. 실제 주소는 `local/hub.json`), CLI 턴 실행·큐·조율·서브에이전트·한도·원격 직접 연결(`/api/room/direct`)·`cloudflared` 자동 터널 |
| `db.cjs` | SQLite(`local/rooms.db`) 초기화 및 스키마 마이그레이션 |
| `index.html` | PC 앱(WebView2) 및 로컬/직결 웹 UI, 설정 도우미 방 제안 카드, 모바일 UI(`.mobile-ui`) |
| `bridge.cjs` | 분리 프로세스로 CLI 턴 실행. **`hub.cjs`의 `runDetached()`가** 작업 JSON을 만들고 `bridge.cjs turn <job>`을 분리 실행한 뒤, 스풀(`local/spool`의 `job`·`result`·`pid`·`ack`·`interim`)에서 결과와 중간 출력을 읽는다. 허브가 재시작돼도 턴은 살아 있고 시작할 때 `recoverDetachedTurns`가 이어받는다. 프로세스가 사라진 채 약 3초(폴링 12회) 지나면 "에이전트 실행이 중단되어…" 오류로 처리 |
| `codex-app-server.cjs`, `codex-ipc.cjs`, `managed-codex.cjs` | Codex App Server IPC 및 관리형 Codex 세션 연동 |
| `limits.cjs` | Codex · Claude · Antigravity 사용량 한도 조회, 신뢰도(`measured`/`reset_estimated`/`unknown`) 및 `usage_limit` 초기화 시각 계산 |
| `work-insights.cjs` | 요청 단위 진행 과정(`requestTimeline`), 모델별 실효율 비교(`modelEfficiency`), 멈춘 작업 자동 진단(`diagnoseStuck`) 집계 모듈 (`hub.cjs` 점진 분리) |
| (`managed-codex.cjs`의 `refreshAgyLimits`) | Antigravity 사용량 파일이 25분 넘게 오래되면 `agy.exe`를 잠깐 띄워 갱신한다(허브가 20분마다 확인 → 약 40분마다 실행). **Windows에서는 `Start-Process -WindowStyle Hidden`으로 숨긴 자기 콘솔을 준다.** 이유: Node의 `windowsHide`는 agy를 콘솔 없이 시작하는데, agy가 내부에서 `cmd.exe`를 띄우면 그 cmd에 새 콘솔이 생기고 기본 터미널(Windows Terminal) 창이 약 40분마다 떴다(사용자 제보, 프로세스 추적으로 agy → cmd.exe와 WT 창 시작이 1ms 차이임을 확인). 숨긴 콘솔이 있으면 cmd.exe가 그것을 물려받아 새 창이 생기지 않는다. `conhost --headless`는 창은 없지만 agy가 사용량을 쓰지 않아 쓰지 않는다. 갱신 뒤에는 `Start-Process -PassThru`로 받은 agy PID를 `taskkill /T`로 정리한다 |
| `handoff.cjs`, `node-mesh.cjs` | 작업 카드 생성/수락/거절/완료(테이블 `handoff_tasks`, `handoff_history`) 및 다중 PC 노드 메시 인계. 같은 방에 제목·할 일·담당자·범위·완료 기준이 같은 미완료 카드가 있으면 새로 만들지 않고 기존 카드를 돌려준다(`duplicate:true`) |
| `remote-sync.cjs` | PC ↔ 원격 사이트(`/api/room/device`) 양방향 릴레이 데몬 |
| `cloudflare-setup.cjs` | 앱 내 원클릭 Cloudflare Workers + D1 자동 설정/배포/연결 검증 |
| `updater.cjs`, `update.ps1` | GitHub 릴리스 확인, ZIP 다운로드·무결성 검증·교체·롤백, 업데이트 진행 상태 판정 |
| `remote-site/handler.mjs` | 원격 사이트 API 핸들러 (`/api/room/device`, `/api/room/browser`, Web Push, 다중 노드 랑데부) |
| `remote-site/page.html` | Cloudflare Worker에서 서빙되는 원격 모바일/웹 UI (직결 자동 페일오버, 첨부, 한도, 푸시 구독) |
| `remote-site/cloudflare/worker.mjs` | Cloudflare Worker 엔트리 (비밀번호 쿠키 인증, `handleRoom` 위임, D1 이벤트 시 Web Push 발송) |
| `remote-site/cloudflare/push.mjs`, `push-payload.mjs` | VAPID 서명 및 RFC 8291(`aes128gcm`) Web Push 본문 암호화 |
| `remote-site/pwa.mjs`, `icons.mjs` | 원격 PWA `manifest.webmanifest`, `sw.js`, 아이콘 서빙 |
| `smoke-test.cjs`, `remote-site/smoke-test.mjs`, `cloudflare-setup-test.cjs` | 핵심 통합/회귀 스모크 테스트 |

> 상위 목차: [ARCHITECTURE.md](../../ARCHITECTURE.md)
- `remote-site/shared-room.mjs`는 다인 협업용 Worker API를 담당한다. 방 범위의 기기 인증, 일회 초대, 메시지 원장과 재전송 중복 방지를 기존 개인 원격 연결 API와 별도 경로에서 처리한다. PC 동기화 계약은 [다중 PC 설계서](../../MULTI-NODE-DESIGN.md)의 P1 ↔ P2 ↔ P3 절을 따른다.
- `hub.cjs`와 `shared-sync.cjs`는 PC 화면의 공유 방을 Worker에 연결한다. `shared_room_create`는 현재 방, 표시 이름, 기기 이름과 Site 소유자 비밀번호(`ownerPassword`)를 받아 서버 방을 만든다. 이후 비밀번호는 저장하지 않고 방 전용 키를 로컬 DB에 보관한다. `shared_invite_create`는 일회용 코드와 만료 시각을, `shared_invite_accept`는 참여한 로컬 방 ID(`createdRoom`)와 상태를 돌려준다. PC 화면은 `sharedRooms`에서 역할·작성자·전송 대기·동기화 상태를 읽는다. 참여자 목록은 인증된 메시지를 수신한 작성자로 채운다.
- 일반 채팅 전송은 연결된 방에서 Worker에 텍스트를 보내고, Worker가 발급한 이벤트를 PC가 다시 읽어 대화에 표시한다. 연결 실패 후에는 저장한 요청 ID와 커서로 재개한다. 처음 불러온 대화는 실행 대기열에 넣지 않는다. 이후 메시지는 Worker가 인증한 작성자 ID를 `shared-permissions.cjs`에 넘겨 허용된 작성자의 글만 로컬 에이전트를 깨운다. 개인 원격 동기화와 새 공개 링크에서 협업 방을 제외한다. 현재 Worker 원장에는 사람이 보낸 텍스트가 기록되며 에이전트 답변은 로컬 방에 남는다.

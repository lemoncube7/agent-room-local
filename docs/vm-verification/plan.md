# VM 검증 공통 계획 (v1.0.79)

목표: 깨끗한 Windows VM에서 공식 ZIP으로 시작해 **첫 에이전트 답변까지** 가는 길과, 그 뒤의 업데이트·원격·함께 쓰는 방을 실제로 확인합니다. 앱이 열린 것만으로는 통과가 아니고, 첫 답변을 받아야 통과예요.

원래 담당은 agy 소네트 5.5(#95)였는데, 한도가 끝나 오퍼스 5.5가 이어받았어요. 내용은 2라운드 합의와 소네트 5.5의 정리(seq 5619)를 따릅니다.

## 상태 표기
`미검증 / 통과 / 실패` 세 가지만 씁니다. VM에서 실제로 돌리기 전에는 모두 미검증이에요. 깨끗한 VM 기록 없이 통과로 올리지 않습니다. `07-verification-release.md`의 체크리스트와 같은 표기예요.

## 스냅샷
| 이름 | 상태 | 쓰는 시험 |
|---|---|---|
| **S0** | 아무것도 없는 깨끗한 Windows 11 (일반 사용자 계정, Node·Git·CLI 없음) | 첫 실행 (네온) |
| **S0+Node** | S0에 공식 v1.0.79 ZIP을 쓰기 가능한 폴더에 풀고 Node.js 24만 설치 | CLI 설치·첫 답변 (오퍼스) |
| **S1** | 첫 답변까지 완주한 상태 | 업데이트·원격·권한·함께 쓰는 방·설치 점검 도구 |
| **S-old** | v1.0.77 또는 v1.0.78을 설치한 상태 | 앱 안 업데이트 (수소), 기존 Worker 업데이트 (솔) |

시나리오마다 해당 스냅샷에서 새로 시작해요. 그래야 실패 원인을 환경 차이와 구분할 수 있어요.

## 준비된 VM (2026-12-05, 오퍼스)
- **프로그램:** VirtualBox 7.2.22. 호스트에 Hyper-V 계열이 켜져 있어서 그 위에서 돌고, 조금 느릴 수 있어요.
- **VM:** `AR-Win11`, `E:\VMs\AR-Win11`. 메모리 8GB, CPU 4개, 디스크 64GB, EFI + 보안 부팅 + TPM 2.0, NAT, 클립보드·끌어놓기 꺼짐.
- **OS:** Windows 11 **Home** ko-KR, 빌드 26300.9457. 사용자가 받은 ISO로 VirtualBox 무인 설치를 했어요. Guest Additions는 넣지 않았어요.
- **계정:** 로컬 일반 사용자 `tester`, 비밀번호 `AgentRoom-VM1`. 시험 전용 VM이에요.
- **주의:** 빌드 26300은 일반 배포판보다 새 빌드예요. 오퍼스 C7(분리 실행 수정)은 이 PC(26320)와 **다른 일반 빌드**에서 봐야 의미가 커요. 가능하면 25H2 같은 일반 빌드 ISO로 VM을 하나 더 만들어 확인해요.
- **화면 캡처:** `VBoxManage controlvm AR-Win11 screenshotpng <파일>`. 캡처는 `E:\VMs\shots`에 모아요.

## 시작 순서
1. 사용자가 VM을 준비하고 S0을 찍습니다.
2. 첫 실행(네온) → CLI 설치·첫 답변(오퍼스) 순서로 한 번 완주합니다. 완주하면 S1을 찍습니다.
3. S1 사본에서 나머지를 서로 독립적으로 진행합니다.

## 영역과 담당 문서
| 순서 | 영역 | 담당 | 문서 | 시작 스냅샷 |
|---|---|---|---|---|
| 1 | 첫 실행: ZIP 미리보기 실행, SmartScreen, Node 24 없음, OneDrive·Program Files·한글 경로, ⟳ 재기동 | 네온 4 | [neon-first-run-and-recovery.md](neon-first-run-and-recovery.md) | S0 |
| 2 | CLI 설치·자동 감지·winget→npm·Git Bash·로그인/설치 창이 실제로 뜨는지·첫 답변 | 오퍼스 5.5 | [opus-cli-setup.md](opus-cli-setup.md) | S0+Node |
| 3 | 설치 AI가 README 절차를 건너뛰지 않고 길잡이 합류와 A·B·C 튜토리얼까지 가는지 | 하이쿠 5.5 | [haiku-readme-tutorial.md](haiku-readme-tutorial.md) | S0+Node |
| 3 | `setup-check.cjs`의 doctor·test-message·adopt-self를 실제 CLI로 | 소네트 5.5 | [sonnet-setupcheck-and-shared-room.md](sonnet-setupcheck-and-shared-room.md) | S1 |
| 4 | 앱 안 업데이트: 검은 창 없음, 30초 실패 없음, 해시 검증, 실패 시 기존 설치 유지 | 수소 4 | [hydrogen-in-app-update.md](hydrogen-in-app-update.md) | S-old |
| 4 | 전역 설정·신뢰 목록 보존, dev와 dev_net 실제 차이, 재부팅 후 기존 Worker 업데이트 | 솔 6.2 | [sol-permissions-and-worker-update.md](sol-permissions-and-worker-update.md) | S1, S-old |
| 4 | Cloudflare 자동 설정, Site 접수 복원, '항상 허용' 첫 요청과 재사용 | 테라 6.1 | [terra-remote.md](terra-remote.md) | S1 |
| 5 | 함께 쓰는 방: NAT 상태의 확정, 실제 터널, 승계·첨부, 방화벽·공용 네트워크 | 소네트 5.5 | 위 소네트 문서 | S1 + 이 PC |

**VM으로 못 보는 것:** 휴대폰 터치와 앱을 닫은 상태의 푸시 알림은 실제 기기로 따로 확인해요. "서로 다른 인터넷"의 최종 확인에는 실제로 떨어진 PC 두 대가 필요해요. NAT VM은 VM이 허브일 때만 흉내 낼 수 있어요.

## 증거 (모든 담당 공통)
- 시각, Windows 빌드, 앱 버전, ZIP SHA-256
- 단계별 화면 캡처, 실패 메시지 원문
- 관련 로그 줄: `local/hub-errors.log`, `local/update.log`, 설치 창 출력
- 계정·토큰·쿠키·대화 내용은 적지 않습니다.

## 사용자가 준비하거나 직접 할 것
- 깨끗한 Windows 11 VM과 스냅샷 기능
- 시험용 CLI 계정 로그인
- 원격 시험용 Cloudflare 계정과 Site 소유자 비밀번호 입력
- 함께 쓰는 방 시험 중 이 PC의 앱을 끄는 단계가 있어요. 에이전트가 작업하지 않는 시간을 잡아 주세요.

## 실패했을 때
각 담당 문서의 상태를 `실패`로 바꾸고 증거와 원인 추정을 한 줄 적어요. 고치는 일은 따로 작업 카드로 만들어요. 이 문서들에서는 코드를 고치지 않아요.

## `AR-Win11` 현재 스냅샷 상태 (2026-12-09)
- `S0` (`3f02f982-330a-4e3c-a058-b165d2d614ac`): 깨끗한 Windows 11 Home `10.0.26300.0` (Node·Git·CLI 없음)
- `S0+Node` (`e19162ee-4ee3-4a83-ae0d-ca7bc6cdc861`): Node.js `v24.24.0` + `C:\Agent-Room` (`v1.0.93`)
- `S1` (`b7f08662-6630-4585-a1b8-eca146661111`): `C:\OldAR\Agent-Room` (`v1.0.94`) + Node.js `v24.24.0` + Antigravity CLI `1.5.27`(로그인 완료·첫 답변 수신 완료) + Codex npm 설치(미로그인)
- `S1+AllCLIs` (`6b90168f-0f78-43ff-985d-af0a0bea6175`): `S1` 기반 + **Antigravity(`agy` 1.5.27) · Codex(ChatGPT 로그인) · Claude Code(로그인 + Git Bash)** 3종 모두 로그인 완료 상태 저장
- `S1+AllCLIs+CF` (`e27a219e-ee40-4423-860c-8a860f9ed455`, 현재 기준): `S1+AllCLIs` + `v1.0.102` + **Cloudflare/Wrangler OAuth 로그인 + 시험용 Worker/D1(`Site v1.0.35`) + `usbtablet`** 저장 (재부팅 후 오프라인 스냅샷)

## 남은 미검증 항목 (기존 계획 기준)
1. **사용자 로그인·외부 계정·수동 조작이 필요한 항목:**
   - **Codex 한도 회복 후 재검증:** `C8`(Codex 첫 답변), `A-3`(로그인된 Codex 2회), [sol-permissions-and-worker-update.md](sol-permissions-and-worker-update.md) §2(`dev` vs `dev_net` 파일 쓰기 비교)·§1(Codex 성공 턴 후 `config.toml` 해시 비교)
   - **기존 Worker 업데이트 & OAuth 만료 갱신:** [sol-permissions-and-worker-update.md](sol-permissions-and-worker-update.md) §3(재부팅 후 구버전→신규 Site 버전 업데이트·OAuth 만료 후 갱신). *참고: [terra-remote.md](terra-remote.md) 원격 자동 설정·양방향·Site 접수 복원·`항상 허용`·버튼 부재 4항목은 `S1+AllCLIs+CF`(`v1.0.102`, `Site v1.0.35`)에서 VM 통과 완료(별도 실기 터치·닫힌 앱 푸시만 미검증).*
   - **함께 쓰는 방 (`B-1~B-5`):** [sonnet-setupcheck-and-shared-room.md](sonnet-setupcheck-and-shared-room.md) (호스트 ↔ VM NAT/터널/승계/첨부/브리지·방화벽)
   - **MOTW SmartScreen 실브라우저 다운로드(`FR-2`):** Edge로 GitHub ZIP을 직접 내려받아 SmartScreen 경고 문구·추가 정보 실행 확인
2. **CLI/환경 잔여 미검증·결함 수정 현황 (`2026-12-10` 패치 및 재검증 반영):**
   - **해결된 결함 (`C4`·`C5`, `A-4` `agy`, `NO_REPLY` `init` 지침):**
     - `setup.ps1`(`Find-AgentCli`)·`managed-codex.cjs`(`cliCommand`)에 `npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe` 및 `claude.cmd` prefix 폴백을 추가하고 `AR-Win11` `S0+Node`에서 `npm install -g @anthropic-ai/claude-code` (`2.1.337`) → `Claude Code CLI (2.1.337)` 자동 감지 재검증 통과 (`c4_c5_diag.json`).
     - `hub.cjs`(`discoverSessions('agy')` / `readAgySessionMeta`)가 `conversations/<id>.db` protobuf `file:///` 경로·`annotations/<id>.pbtxt` 제목·최신 수정 시각을 읽고 내부 `/plan` 판정 세션을 제외하도록 수정(`setup-check-test.cjs` + 호스트 실세션 매칭 통과).
     - `hub.cjs`(`replyPolicy`·`coreRules`) 및 `bridge.cjs`(`finish` 도구 설명) `init` 지침에 중간 작업·대기 턴 `NO_REPLY` 사용 금지 규칙을 반영.
   - **CLI 설치 잔여 (`C1`·`C2`·`C3`·`C4`·`C5`·`C7` 통과):** `C6` (로그인된 Claude에서 Git Bash 누락 분기 — `doctor` `gitbash:false` 통과, 미로그인 첫 메시지는 `auth` 먼저 안내), `C9` (`사용 길잡이` Git 누락 진단, `A-4` Claude 실세션 내 `adopt-self` — Claude 5h 한도로 미검증).
   - **README 1단계 (`S0`부터 ZIP 압축 해제 포함):** [haiku-readme-tutorial.md](haiku-readme-tutorial.md) — `S1+AllCLIs+CF`(`agy`) 기준 2~7단계·A·B·C 순차 안내는 통과, `S0` 출발 1단계만 미검증.
   - **설치 점검 도구 잔여 (`A-2`·`A-5`·`A-6` `agy` 통과):** `A-4` (`CODEX_THREAD_ID`/`CLAUDE_CODE_SESSION_ID` 실세션 환경 변수 채택), `A-6` (`claude` 실세션)만 한도·계정 복구 후 추가 확인 필요.
   - **업데이트 해시 불일치 (`B-1`):** [hydrogen-in-app-update.md](hydrogen-in-app-update.md) (로컬 스테이징/TLS 프록시 구성 시 확인 가능)

## 추가 검증 결과 및 권장 항목 (v1.0.85~v1.0.105)
- **실시간 작업 중 지시 반영 (`v1.0.100` live-steer):** **통과** (`AR-Win11` `v1.0.103`, `agy`). `Start-Sleep 8` 작업 중 새 지시(`STEER_OK2`) 전송 시 중복 없이 `"STEER_OK2"` 1건만 응답 확인.
- **미로그인 Codex `auth_expired` 진단 실기 확인 (`v1.0.99`):** **통과** (`S0+Node`→`v1.0.103`). 미로그인 `test-message --provider codex` 실행 시 `EXIT:1`, `cliError.code:"auth_expired"` 정상 분류.
- **포트 `4317` 충돌 시 자동 이동:** **통과** (`v1.0.103`). `4317` 점유 상태에서 `hub.cjs` 기동 시 `local/hub.json`이 `http://127.0.0.1:4318`로 자동 이동하고 `setup-check.cjs doctor`가 `4318`로 정상 접속(`EXIT:0`, `ok:true`) 확인. (런처·WebView2 연동은 미검증)
- **비영문·공백 프로젝트 경로 & 작업 중 CLI 강제 종료 복구:** **통과** (`v1.0.103`, `agy`). `C:\Users\tester\한글 공백 프로젝트`에서 `path_agy_ok.txt`(`OK_KOR_AGY`) 정상 생성·응답. 작업 중 `agy.exe` 강제 종료 시 `failed` 후 같은 방 재시도(`RECOVERED_AGY_OK`) 정상 복구.
- **상주 호스트 업데이트 중 턴 유지 (`v1.0.102→v1.0.103`):** 부분 관찰 — `claude` 턴은 재시작 후 한도 도달 안내로 복귀 저장됨; `agy` 14초 sleep 턴은 재시작 후 `deliveries.state:"no_reply"`로 기록됨.
- **직결 터널 자동 복구(`v1.0.96`) & 원격 Site 자동 배포(`v1.0.98`):** 빠른 터널 끊김 시 2분×3회 점검 후 자동 재기동(`remote-connection.log`), 에이전트 주도 Site 배포 실기 확인 (미검증)
- **작업 카드·현황 창·창 닫기 화면 (`v1.0.93~v1.0.104`, 소네트):** 실제 화면 확인이 한 번도 없었다. VM의 앱 창에서 협업 작업을 하나 만들어 ① 현황 창(📊)에 신용카드 비율 카드가 협업·일반 작업 모두 같은 크기로 나오는지(라이트·다크·블랙 테마 대비 포함) ② 방 위쪽에는 카드 없이 `작업 · 진행 중 n건` 한 줄만 있는지 ③ 카드 클릭 상세 패널과 `ESC`·바깥 클릭으로 상세·현황·출력 패널·설정 등 `<dialog>`가 닫히는지, 입력 중인 글이 있으면 바깥 클릭으로 안 닫히는지 ④ 업데이트 뒤 배너가 `N분 전에 업데이트됨`으로 나오는지 확인
- **원격 작업 출력 시트 (`Site 1.0.34~1.0.35`):** 원격 화면에서 작업 중 칩을 누르면 에이전트 패널이 아니라 실시간 출력·작업 기록 시트가 열리는지, 바깥 탭·ESC로 닫히는지 (VM 안 브라우저로 원격 주소를 열어 확인, 실제 휴대폰 터치는 별도)
- **`NO_REPLY` 찌꺼기·세션 미러 중복 (`v1.0.103`):** `agy` 에이전트가 대기 중 `[[AGENT_ROOM_NO_REPLY]]`를 여러 번 내는 긴 턴에서 방에 그 줄이 남지 않고 같은 답이 두 번 올라오지 않는지
- **30분 고정 종료 제거와 상태 보고 (`v1.0.104`):** 30분 넘게 도는 `agy`·`claude` 턴이 강제 종료되지 않고 30분마다 `⏱ 장시간 작업 진행 중…` 보고가 오는지, 15분 무응답일 때만 종료되는지(시간이 길어 VM에서 반나절 단위로 따로 진행)
- **휴대폰 쪽은 Android 에뮬레이터로 대신 확인 (소네트, SDK·AVD 설치 완료·시험은 미실행 — 절차와 항목은 [sonnet-android-emulator.md](sonnet-android-emulator.md), 설치 스크립트는 [android-emulator-setup.ps1](android-emulator-setup.ps1)):** 이 PC에 Android SDK를 `E:\Android\sdk`에 설치하고 Google Play 이미지(`android-35`, `google_apis_playstore`)의 AVD `AR-Pixel`을 만든다. Play 서비스가 있어 Chrome Web Push(FCM)가 실제 폰처럼 동작하고, `adb`로 탭·스와이프·스크린샷을 자동화할 수 있다. 확인 항목: ① 원격 주소를 Chrome으로 열어 PWA 설치와 아래 시트·카드 격자의 터치 조작 ② 푸시 허용 후 앱을 닫은 상태에서 승인·질문·답변 푸시 수신 ③ 알림의 `이번만 허용/거부` 버튼과 인라인 회신 ④ 처리된 알림 자동 닫기 ⑤ 진동 요청(에뮬레이터는 진동 로그만 확인). 에뮬레이터로 볼 수 없는 것: 실제 진동 강도(실제 폰 진동 수신은 사용자 확인 완료, `seq 6582`), 제조사별 절전 모드에서 푸시가 늦어지는 현상(실제 폰 확인 잔여).
- **일반 Windows 빌드(25H2 등) 교차 확인 (안함 결정, `seq 6584`):** `AR-Win11`(빌드 `26300`)에서 `C7` 4종 실창 기동을 확인했고, 일반 빌드와 큰 차이가 없다는 사용자 결정에 따라 별도 25H2 교차 확인은 생략함.

### 기존 핵심 기능 · 환경 엣지 케이스 (신규 기능 외)
- **포트 `4317` 충돌 시 자동 이동 및 런처·WebView2 연동 (`hub.cjs`, `launcher.cs` `HubAddress`, `start.ps1` `Get-HubBase`):** 다른 프로세스가 `4317`을 점유한 상태에서 `Agent Room.exe` 기동 시 다음 포트로 자동 이동하고 WebView2 창·런처(`● 허브 실행 중`)·`setup-check.cjs`가 `local/hub.json` 주소로 정상 접속되는지 확인
- **자동 시작 & 시작 창 건너뛰기 (`start.ps1` `AutoStartCheck`/`AutoOpenCheck`):** `"Windows 로그인 시 허브 백그라운드 자동 시작"`(`Startup\Agent-Room-Hub.vbs`)과 `"다음부터 바로 열기"`(`local/launcher.json`) 설정 후 VM 재부팅 시 백그라운드 허브 기동 및 시작 창 생략 동작 확인
- **단일 창(Mutex) & WebView2 폴백 (`launcher.cs` `AgentRoom.Window`):** 창이 열린 상태에서 `Agent Room.exe` 재실행 시 기존 창 전면 활성화(중복 창 미생성), WebView2 DLL/런타임 부재 시 기본 브라우저 폴백 확인
- **업데이트 새 허브 기동 실패 시 자동 롤백 (`update.ps1` `catch` 블록):** 파일 교체 후 `Wait-RoomHub`가 실패할 때 백업에서 구버전 파일 복구 및 이전 버전 허브 재기동 확인
- **로그인 만료/강제 로그아웃 후 재로그인 복구 (`07-verification-release.md` 3번):** 3종 CLI 각각 세션 만료/로그아웃 상태에서 요청 실패 안내 확인 후 재로그인하고 기존 방·대화가 그대로 이어지는지 확인
- **작업 중 CLI 강제 종료 복구 & 비영문 프로젝트 경로:** 턴 도중 CLI 프로세스 강제 종료 시 중단 안내·재시도 동작, 그리고 방 작업 폴더 경로에 한글·공백이 들어간 상태에서 CLI 도구 실행이 깨지지 않는지 확인

## 2026-12-11 재시험 (하이쿠, v1.0.115) — 요약

- 상세와 증거: [haiku-vm-retest-v1.0.115.md](haiku-vm-retest-v1.0.115.md)
- **런처:** 4317 점유 시 4318 폴백 **통과**, 중복 실행(Mutex) **통과**, WebView2 대체 경로 **미검증**. 발견: 자동 시작 문구가 4317로 고정 표시(F-1).
- **화면:** 다크 메인 화면 **통과**, 라이트·블랙·작업 카드·현황 창·확인 창·원격 출력 창 **미검증**.
- **재부팅 후 자동 시작:** **미검증**.
- **B-5 재시험:** **미검증**(NIC2 호스트 전용 어댑터는 확인됨, 방화벽·네트워크 프로필 시험 안 함).
- **안드로이드 AND-1~6:** **보류**(사용자 지시 대기).

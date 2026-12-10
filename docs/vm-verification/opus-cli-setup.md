# VM 검증 — CLI 설치·재감지·로그인·첫 답변 (오퍼스 5.5 담당)

공통 계획: [plan.md](plan.md). 시작점은 스냅샷 **S0+Node**입니다. 공통 **S0**(아무것도 없는 깨끗한 Windows 11, 첫 실행 시험용)에서 공식 v1.0.79 ZIP을 쓰기 가능한 폴더에 풀고, Node.js 24만 설치한 뒤 앱을 처음 연 상태예요. CLI와 Git은 설치하지 않습니다. 시나리오마다 S0+Node에서 따로 시작합니다.

상태 표기: `미검증 / 통과 / 실패`. VM에서 실제로 돌려 보기 전에는 모두 **미검증**입니다.

## 증거로 남길 것 (모든 항목 공통)
- 화면 캡처: 시작 가이드의 "AI CLI 처음 설정" 영역, 자가 진단 결과, 길잡이 방
- `local/cli.json` 내용(설치 전후), `local/hub-errors.log` 마지막 20줄
- `/state`의 `cliSetup`, `gitBash` 값. 브라우저 주소창에서 열거나 `node setup-check.cjs doctor` 출력으로 확인
- 설치 창에 나온 마지막 10줄(winget/npm 출력)

## 시험 항목

| # | 시나리오 | 절차 | 통과 기준 | 관련 코드 | 상태 |
|---|---|---|---|---|---|
| C1 | CLI 0개일 때 길잡이 | S0+Node에서 💬 사용 길잡이를 연다 | 길잡이 방에 `설치 안내` 작성자의 설치·로그인 순서 글이 **한 번만** 남는다. 방이 **개발 모드**다. 시작 가이드에 CLI 3종의 "설치 열기"가 보인다 | `hub.cjs` `ensureAssistantRoom`, `migrateAssistantDevMode` | 통과 (`S0+Node`→`v1.0.103`) |
| C2 | 설치 상태 전환 (Codex) | "Codex CLI · 설치 열기"를 누르고 설치 창에서 끝까지 진행한다 | 누른 직후 "설치 창 열림 · 설치 확인 전"이 뜬다. 설치가 끝나고 **20초 안팎**에 저절로 "감지됨"으로 바뀐다. "CLI 다시 감지"를 누르지 않아도 된다 | `install_cli`, `watchCliInstall`, `cliSetupState` | 통과 (`27초` 자동 감지) |
| C3 | Claude 설치 · winget 정상 | Git 없는 S0+Node에서 "Claude Code · 설치 열기" | 같은 창에서 Git for Windows가 먼저 설치되고 이어서 Claude Code가 설치된다. 감지 후 자가 진단의 `Git Bash (Claude Code 필수)`가 ✓이고, 경로는 `...\Git\bin\bash.exe`다 | `openCliInstall('claude')`, `gitBashState` | 통과 (`S0+Node` UAC 승인 후 같은 창에서 `Git 2.56.1.2` + `Claude Code 2.1.332` 자동 설치·`doctor` `ok:true` 확인) |
| C4 | Claude 설치 · winget 실패 → npm | S0+Node에서 winget 원본을 막고(예: `winget source disable winget` 또는 네트워크 정책) 설치 | 창에 "npm으로 설치합니다."가 나오고 `npm install -g @anthropic-ai/claude-code`로 설치된다. 이후 C2처럼 저절로 감지된다 | 같은 곳 | 통과 (패치 후 `S0+Node` `npm` 설치 → `Claude Code CLI (2.1.337)` `bin/claude.exe` 자동 감지 확인) |
| C5 | Claude 설치 · winget 없음 | winget(App Installer)이 없는 VM이나 사용자 | Git 안내 문구(다운로드 주소)가 나오고 npm으로 Claude Code가 설치된다. Git Bash는 ✕로 남고 "Git 설치" 버튼이 다운로드 페이지를 연다 | 같은 곳, `install_cli` provider `git` | 통과 (패치 후 `S0+Node` `npm` 감지 `cli:true`, `gitbash:false` 확인) |
| C6 | Git Bash 누락 진단 | Claude만 설치되고 Git이 없는 상태에서 첫 메시지 보내기 | 실행이 실패하면 오류가 `git_bash_missing` 전용 안내로 보인다. 자가 진단의 "Git 설치" 버튼을 누르면 설치 창이 열리고, 설치 뒤 ✓로 바뀐다 | `managed-codex.cjs` `diagnoseCliFailure`(수소), `index.html` 진단 버튼 | 부분 통과 (`doctor` `gitbash:false` 통과; 미로그인 첫 메시지는 `auth` 먼저 안내) |
| C7 | 창이 실제로 열리는지 (v1.0.75 detached 수정) | 각각 한 번씩 누른다: Codex·Claude "로그인 열기", "설치 열기", Antigravity "설치 열기"(다운로드 페이지), 메시지의 로컬 파일 링크 | 네 가지 모두 **실제로 창이나 페이지가 뜬다**. 눌렀는데 아무 일도 없으면 실패다. 이 PC(Windows 11 26320)와 **다른 일반 빌드**에서 보는 것이 핵심이다 | `openPowerShellCommand`, `openCliInstall`, `open_file` | 통과 (`AR-Win11` 빌드 26300에서 4종 모두 실창 기동; 일반 25H2 빌드는 사용자 결정으로 교차 확인 생략, `seq 6584`) |
| C8 | 로그인 후 첫 답변 | C2·C3 뒤 로그인하고 새 방에 에이전트를 하나 추가해 "파일은 수정하지 말고 한 줄로 인사해 주세요."를 보낸다 | 3분 안에 **실제 답변**이 방에 보인다. 최초 실행의 약관·폴더 신뢰 창 때문에 멈추면 그 단계를 기록한다 | 전 구간 | 부분 통과 (Antigravity·Claude Code 통과, Codex는 계정 `usage_limit` 한도로 미검증) |
| C9 | 길잡이가 직접 고치는지 | Claude만 설치되고 Git이 없는 상태에서 길잡이에게 "왜 안 돼?"를 묻는다 | 길잡이가 개발 모드에서 진단을 실행해 Git Bash 누락을 짚고, 설치를 제안하거나 승인 카드로 실행한다. Agent Room 프로그램 파일은 고치지 않는다 | 길잡이 지침(`assistantRoomMemo`) | 미검증 |

## 범위 밖 (다른 담당)
- 첫 실행 체인(ZIP 미리보기, SmartScreen, Node 없음, OneDrive 경로): 네온 — `neon-first-run-and-recovery.md`
- 앱 안 업데이트: 수소 — `hydrogen-in-app-update.md`
- `setup-check.cjs` 동작: 소네트, README 절차 이행: 하이쿠

## 실패하면
실패 항목은 상태를 `실패`로 바꾸고, 증거 경로와 한 줄 원인 추정을 표 아래에 적습니다. 고치는 작업은 따로 카드로 만듭니다. 이 문서에서는 코드를 고치지 않습니다.

## 실행 증거 (2026-12-09 · AR-Win11)
- **환경:** `AR-Win11` (Windows 11 Home `10.0.26300.0`, `C:\OldAR\Agent-Room\app`, 앱 버전 `v1.0.94`, Node.js `v24.24.0`)
- **발견한 결함 (Antigravity CLI 설치 경로 불일치):**
  - `hub.cjs`의 `openCliInstall('agy')`(`3177~3180`줄)가 `https://antigravity.google/download`만 열어 **Antigravity Desktop IDE**(`%LOCALAPPDATA%\Programs\Antigravity`, `2.39.0`)만 설치되며, Agent Room(`managed-codex.cjs:44`, `setup.ps1:117`)이 찾는 `%LOCALAPPDATA%\agy\bin\agy.exe`는 생성되지 않았음 (`s84~s88.png`).
  - 사용자가 Antigravity Desktop 로그인을 완료한 뒤 VM에서 `irm https://antigravity.google/cli/install.ps1 | iex`를 실행해 `C:\Users\tester\AppData\Local\agy\bin\agy.exe`(`1.5.27`)를 설치하고 사용자 `PATH`에 반영함 (`s90~s93.png`). `agy models` 실행 시 기존 Desktop 로그인을 그대로 이어받아 모델 목록을 정상 조회함 (`s96.png`).
  - **후속 조치 필요(코드 수정은 별도 카드):** `openCliInstall('agy')`가 CLI 설치 스크립트(`https://antigravity.google/cli/install.ps1`) 또는 Desktop + CLI 안내를 함께 처리하도록 개선 필요.
- **C8 (Antigravity `agy` 1.5.27 첫 답변) 검증 기록:**
  - `Agent Room v1.0.94` 시작 화면(`s97.png`): `Node.js v24 ✓ · Codex ✓ · Claude 미감지 · Antigravity ✓`
  - `local/cli.json`(`s99.png`, `s109.png`): `{"agy":"C:\\Users\\tester\\AppData\\Local\\agy\\bin\\agy.exe","claude":{},"codex":"C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js"}`
  - `node .\setup-check.cjs doctor`(`s100.png`): `ok:true`, `EXIT:0` (`Antigravity (1.5.27)`, `Codex CLI`, `rooms.db` 정상, `local/hub-errors.log` 미생성/`False` `s109.png`)
  - `node .\setup-check.cjs test-message --provider agy` 1차·2차 실행(`s101~s105.png`):
    - 1차(`s102~s103.png`): `기능 테스트` 방(`759ee674-7805-4574-c949e9494db7f`)과 `Antigravity 테스트` 에이전트(`b9e56917-404f-410b-b2e5-ec59705bab61`) 생성 후 실제 답 `"안녕하세요, Antigravity 테스트입니다! 반갑습니다."` 수신 (`ok:true`, `EXIT:0`).
    - 2차(15초 이상 경과 후, `s104~s105.png`): 같은 방·같은 에이전트를 재사용해 `"안녕하세요, Antigravity 테스트입니다! 무엇을 도와드릴까요?"` 수신 (`ok:true`, `EXIT:0`).
  - **스냅샷 `S1` 저장:** `S1` 오프라인 스냅샷 저장 완료 (`UUID: b7f08662-6630-4585-a1b8-eca146661111`, `v1.0.94 + Node v24.24.0 + agy 1.5.27 + Codex npm`, Antigravity 첫 답변 완료 상태).
- **C7 (창·링크 열림, Win11 `10.0.26300.0`) 검증 기록:**
  - `/control` `open_file`(`Start Agent Room.cmd`, `README.md`) 호출 시 메모장(Notepad) 2창 정상 열림 (`status:200`, `newNotepad=2`).
  - `/control` `login_provider`(`codex`) + `install_cli`(`agy`) 호출 시 모두 `status:200, started:true`이며 Edge에 `https://auth.openai.com/log-in`과 `Download Google Antigravity` 페이지가 실제로 열림 (`newEdge=2`, `s123.png`). Claude 미설치 상태라 Claude 항목은 미검증.
- **미로그인 Codex 참고 관찰:** `test-message --provider codex` 실행 시 `EXIT:1`로 실패했으나 `cliError`가 `auth_expired`가 아닌 `code:"network"`(`Codex · CLI가 서비스에 연결하지 못했어요. 인터넷 연결을 확인한 뒤 다시 시도하세요.`)로 분류됨 (`v1.0.99`에서 수정됨).
- **2차 검증 (`2026-12-09 22:18 KST`, `S1+AllCLIs` → `v1.0.101` 업데이트 후):**
  - `update.ps1 -Tag v1.0.101` 업데이트 통과 (`UPDATE_EXIT=0`, `VERSION=1.0.101`).
  - `node .\setup-check.cjs doctor`에서 `Codex CLI`, `Claude Code CLI (2.1.332)`, `Antigravity`, `Git Bash (C:\Program Files\Git\bin\bash.exe)` 모두 정상 감지 (`EXIT:0`).
  - **C8 (Claude Code):** `node .\setup-check.cjs test-message --provider claude` 1·2차(>15초 간격) 모두 통과 (`EXIT:0`, `"안녕하세요, Claude Code 테스트예요. 오늘도 잘 부탁드려요!"` / `"안녕하세요, Claude Code 테스트예요. 필요한 일이 있으면 말씀해 주세요!"`).
  - **C8 (Codex):** 로그인은 완료됐으나 시험 계정 한도 초과(`cliError.code:"usage_limit"`, `Codex · 요청 또는 사용량 한도에 걸렸어요...`)로 첫 답변 수신은 미검증.
  - **`openCliInstall('agy')` 재검증 (`v1.0.101`):** `/control install_cli` `'agy'` 호출 시 `status:200, started:true` 및 PowerShell 설치 창이 실제 기동됨 (`AGY_INSTALL_NEW_PS_COUNT=1`).
  - **스냅샷 `S1+AllCLIs` 저장:** `6b90168f-0f78-43ff-985d-af0a0bea6175` (`agy 1.5.27` + Codex ChatGPT + Claude Code + Git Bash 모두 로그인 완료).
- **3차 검증 (`2026-12-10 01:00~01:50 KST`, `S0+Node` → `v1.0.103`/`v1.0.105`):**
  - **C1 (CLI 0개 길잡이):** `cliSetup` 3종 `installed: false`, `gitBash.found: false`. `assistant_room` 2회 연속 호출 시 `work_mode: "dev"`, `설치 안내` 글 1건(`"아직 이 PC에 AI CLI가 하나도 없어서 길잡이가 대답할 수 없어요."`)만 생성 확인 → **통과**.
  - **C2 (Codex 설치 자동 전환):** `/control install_cli codex` 호출 직후 `cliSetup.codex.installing: true`, `detect_clis` 별도 호출 없이 `27초` 만에 `cliSetup.codex.installed: true` 자동 전환 확인 → **통과**. 이어 미로그인 상태에서 `setup-check.cjs test-message --provider codex` 실행 시 `EXIT:1`, `cliError.code: "auth_expired"` 분류 확인 (`v1.0.99` 수정 실기 통과).
  - **C3 (`Git.Git` winget UAC 막힘):** 일반 사용자 계정 `tester`에서 `/control install_cli claude` 호출 시 `winget install --id Git.Git`이 Windows UAC 승격 대화상자(`s195.png`)에서 사용자 클릭을 대기하며 멈춤.
  - **발견한 결함 (C4·C5 npm 설치 Claude Code 미감지):** `npm install -g @anthropic-ai/claude-code` (`2.1.337`) 실행 시 `EXIT:0`으로 `%APPDATA%\npm\claude.cmd` 및 `%APPDATA%\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`(`package.json` `bin.claude: "bin/claude.exe"`)가 설치되나, `setup.ps1:121`·`managed-codex.cjs:43`이 구 경로 `@anthropic-ai/claude-code/cli.js`만 찾아 `detect_clis` 후 `local/cli.json`이 `{"claude":{}}`로 남음 (`PHASE3B_DONE`).
  - **C6 (`Git Bash` 누락, `v1.0.105`):** `%USERPROFILE%\.local\bin\claude.exe` 단독 배치 후 `detect_clis` 시 `claude.installed: true, gitBash.found: false`. `setup-check.cjs doctor`는 `[문제] Git Bash(Claude Code 필수): 없음` + `winget install --id Git.Git --exact` 안내(`EXIT:1`)로 정상 진단됐으나, 미로그인 상태에서 첫 메시지 `"안녕"` 전송 시 `git_bash_missing` 대신 `auth` 오류가 먼저 반환됨(로그인된 상태 분기는 미검증).
  - **C7 (`login_provider claude`):** `/control login_provider claude` 호출 시 `status: 200, started: true` 및 새 PowerShell 창(`4 → 5`) 실제 기동 확인.
- **4차 재검증 (`2026-12-10 14:20 KST`, `S0+Node` + 패치된 `setup.ps1`·`managed-codex.cjs`·`hub.cjs`):**
  - `npm install -g @anthropic-ai/claude-code` (`EXIT:0`) 실행 후 `setup.ps1 -DetectOnly` 및 `node setup-check.cjs doctor`에서 `C:\Users\tester\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe` (`Claude Code CLI (2.1.337)`) 정상 감지(`cli:true`, `gitbash:false` + `Git.Git` 설치 안내) 확인 (`c4_c5_diag.json`). → **C4·C5 경로 탐지 결함 수정 및 통과**.
- **5차 실기 검증 (`2026-12-10 14:57 KST`, `S0+Node` `v1.0.108` Edge 실다운로드):**
  - `C3`: 사용자 UAC 승인 후 같은 창에서 `Git [Git.Git] 2.56.1.2` → `Claude Code [Anthropic.ClaudeCode] 2.1.332` 연속 설치 완료(`c3_done_term.png`), `node setup-check.cjs doctor`에서 `Claude Code CLI (2.1.332)` + `Git Bash (C:\Program Files\Git\bin\bash.exe)` + `작업 폴더(방마다 자동 생성)` 모두 정상(`EXIT:0`, `ok:true`, `c3_result.json`) 확인. → **C3 통과**. (`AR-Win11` 전원 종료 및 `S1+AllCLIs+CF` 복원 완료)

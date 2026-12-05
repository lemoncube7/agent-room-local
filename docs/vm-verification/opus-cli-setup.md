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
| C1 | CLI 0개일 때 길잡이 | S0+Node에서 💬 사용 길잡이를 연다 | 길잡이 방에 `설치 안내` 작성자의 설치·로그인 순서 글이 **한 번만** 남는다. 방이 **개발 모드**다. 시작 가이드에 CLI 3종의 "설치 열기"가 보인다 | `hub.cjs` `ensureAssistantRoom`, `migrateAssistantDevMode` | 미검증 |
| C2 | 설치 상태 전환 (Codex) | "Codex CLI · 설치 열기"를 누르고 설치 창에서 끝까지 진행한다 | 누른 직후 "설치 창 열림 · 설치 확인 전"이 뜬다. 설치가 끝나고 **20초 안팎**에 저절로 "감지됨"으로 바뀐다. "CLI 다시 감지"를 누르지 않아도 된다 | `install_cli`, `watchCliInstall`, `cliSetupState` | 미검증 |
| C3 | Claude 설치 · winget 정상 | Git 없는 S0+Node에서 "Claude Code · 설치 열기" | 같은 창에서 Git for Windows가 먼저 설치되고 이어서 Claude Code가 설치된다. 감지 후 자가 진단의 `Git Bash (Claude Code 필수)`가 ✓이고, 경로는 `...\Git\bin\bash.exe`다 | `openCliInstall('claude')`, `gitBashState` | 미검증 |
| C4 | Claude 설치 · winget 실패 → npm | S0+Node에서 winget 원본을 막고(예: `winget source disable winget` 또는 네트워크 정책) 설치 | 창에 "npm으로 설치합니다."가 나오고 `npm install -g @anthropic-ai/claude-code`로 설치된다. 이후 C2처럼 저절로 감지된다 | 같은 곳 | 미검증 |
| C5 | Claude 설치 · winget 없음 | winget(App Installer)이 없는 VM이나 사용자 | Git 안내 문구(다운로드 주소)가 나오고 npm으로 Claude Code가 설치된다. Git Bash는 ✕로 남고 "Git 설치" 버튼이 다운로드 페이지를 연다 | 같은 곳, `install_cli` provider `git` | 미검증 |
| C6 | Git Bash 누락 진단 | Claude만 설치되고 Git이 없는 상태에서 첫 메시지 보내기 | 실행이 실패하면 오류가 `git_bash_missing` 전용 안내로 보인다. 자가 진단의 "Git 설치" 버튼을 누르면 설치 창이 열리고, 설치 뒤 ✓로 바뀐다 | `managed-codex.cjs` `diagnoseCliFailure`(수소), `index.html` 진단 버튼 | 미검증 |
| C7 | 창이 실제로 열리는지 (v1.0.75 detached 수정) | 각각 한 번씩 누른다: Codex·Claude "로그인 열기", "설치 열기", Antigravity "설치 열기"(다운로드 페이지), 메시지의 로컬 파일 링크 | 네 가지 모두 **실제로 창이나 페이지가 뜬다**. 눌렀는데 아무 일도 없으면 실패다. 이 PC(Windows 11 26320)와 **다른 일반 빌드**에서 보는 것이 핵심이다 | `openPowerShellCommand`, `openCliInstall`, `open_file` | 미검증 |
| C8 | 로그인 후 첫 답변 | C2·C3 뒤 로그인하고 새 방에 에이전트를 하나 추가해 "파일은 수정하지 말고 한 줄로 인사해 주세요."를 보낸다 | 3분 안에 **실제 답변**이 방에 보인다. 최초 실행의 약관·폴더 신뢰 창 때문에 멈추면 그 단계를 기록한다 | 전 구간 | 미검증 |
| C9 | 길잡이가 직접 고치는지 | Claude만 설치되고 Git이 없는 상태에서 길잡이에게 "왜 안 돼?"를 묻는다 | 길잡이가 개발 모드에서 진단을 실행해 Git Bash 누락을 짚고, 설치를 제안하거나 승인 카드로 실행한다. Agent Room 프로그램 파일은 고치지 않는다 | 길잡이 지침(`assistantRoomMemo`) | 미검증 |

## 범위 밖 (다른 담당)
- 첫 실행 체인(ZIP 미리보기, SmartScreen, Node 없음, OneDrive 경로): 네온 — `neon-first-run-and-recovery.md`
- 앱 안 업데이트: 수소 — `hydrogen-in-app-update.md`
- `setup-check.cjs` 동작: 소네트, README 절차 이행: 하이쿠

## 실패하면
실패 항목은 상태를 `실패`로 바꾸고, 증거 경로와 한 줄 원인 추정을 표 아래에 적습니다. 고치는 작업은 따로 카드로 만듭니다. 이 문서에서는 코드를 고치지 않습니다.

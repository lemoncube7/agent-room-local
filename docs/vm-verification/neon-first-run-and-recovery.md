# VM 검증 절차서 — 첫 실행 체인 & 허브 복구 (네온 4)

- **담당:** 네온 4 (`agy/gemini-4-neon-low`)
- **대상 버전:** 공식 Windows 릴리스 ZIP `v1.0.79`
- **기준 스냅샷:** `S0` (Node.js · AI CLI · Git 미설치 상태의 깨끗한 Windows 10/11 VM)
- **현재 상태:** `미검증` (VM 확보 전, 절차·통과 기준·증거 기록 양식만 사전 확정)

---

## 검증 항목 요약표

| ID | 시나리오 | 우선순위 | 기준 스냅샷 | 상태 |
|---|---|---|---|---|
| **FR-1** | ZIP 미리보기 창 안에서 `Agent Room.exe` 바로 실행 | P0 (최우선) | `S0` | 통과 |
| **FR-2** | 인터넷 다운로드(MOTW) + SmartScreen 첫 실행 | P0 (최우선) | `S0` | 통과 (`v1.0.108` Edge 다운로드 SmartScreen 확인; 추출 `webview2\*.dll` MOTW `0x80131515` 차단 결함 발견→수정 후 실창 기동 확인) |
| **FR-3** | Node.js 24 미설치 / 24 미만 안내 팝업 및 설치 직후 재실행 | P0 (최우선) | `S0` | 통과 |
| **FR-4** | OneDrive 동기화 폴더 · 쓰기 불가(`Program Files`) 경로 경고 | P1 (높음) | `S0` | 통과 |
| **FR-5** | 한글·공백 포함 경로 정상 기동 (`local/rooms.db` 생성) | P1 (높음) | `S0` | 통과 |
| **FR-6** | 허브(`node.exe`) 강제 종료 후 WebView2 상단 `⟳` 재기동 버튼 | P1 (높음) | `S1` (첫 답변 완료 사본) | 통과 (`S0+Node` 앱 창에서 확인) |

---

## 상세 절차 및 통과 기준

### FR-1. ZIP 미리보기 내부 실행 경고 (`launcher.cs`)
- **절차:**
  1. `S0`에서 `Agent-Room-v1.0.79-Windows.zip`을 다운로드하고 SHA-256을 확인한다.
  2. 압축을 풀지 않고 Windows 탐색기로 ZIP을 열어 내부의 `Agent Room.exe`를 직접 더블클릭한다.
- **통과 기준:**
  - 조용히 종료되거나 무반응이 되지 않고, `start.ps1 파일을 찾을 수 없습니다` 및 일반 폴더(`D:\Agent-Room` 등)에 압축 해제 후 실행하라는 경고 팝업(`Agent Room - 압축 해제 필요`)이 즉시 표시된다.
- **실패 기준:** 아무 팝업 없이 종료되거나 PowerShell 오류 창만 뜨고 닫힘.

### FR-2. SmartScreen / 인터넷 다운로드 첫 실행
- **절차:**
  1. 브라우저로 내려받은 공식 ZIP을 일반 폴더(예: `C:\Agent-Room`)에 전부 압축 해제한다.
  2. `Agent Room.exe`를 실행한다.
- **통과 기준:**
  - Windows SmartScreen 경고가 뜨는 경우 `추가 정보 → 실행`으로 정상 진입한다.
  - Windows Defender가 `Agent Room.exe`를 격리하지 않고 실행 화면(또는 Node.js 안내 팝업)으로 넘어간다.
- **기록할 증거:** SmartScreen 표시 문구, Defender 알림 유무.

### FR-3. Node.js 24 미설치 / 24 미만 안내 및 설치 직후 재실행 (`start.ps1`)
- **절차:**
  1. **미설치 상태(`S0`):** `Agent Room.exe` 실행 → 안내 팝업 문구 확인 → 확인 클릭 시 `https://nodejs.org/`가 열리는지 확인.
  2. *(선택)* **24 미만 상태(예: Node 22):** `현재 PC에 Node.js v22 이(가) 감지되었지만, Agent Room은 Node.js 24 이상이 필요합니다.` 문구 확인.
  3. 공식 `.msi`로 **Node.js 24 LTS**를 설치한다.
  4. **PC 재부팅이나 `explorer.exe` 재시작 없이** 바로 `Agent Room.exe`를 다시 실행한다.
- **통과 기준:**
  - 안내 팝업에 **"Node.js 24를 설치한 뒤 Agent Room.exe를 다시 실행해 주세요."**가 명확히 보인다.
  - Node.js 24 설치 직후 탐색기를 재시작하지 않아도 `Resolve-NodeExe`(레지스트리 `PATH` / 기본 설치 경로 폴백)가 Node 24를 찾아 시작 화면에 `Node.js v24 ✓`를 표시하고 앱 창이 정상 열린다.

### FR-4. OneDrive 동기화 폴더 & 쓰기 불가(`Program Files`) 경고 (`start.ps1`)
- **절차:**
  1. **OneDrive 테스트:** `%USERPROFILE%\OneDrive\Desktop\Agent-Room` (또는 OneDrive 동기화 폴더)에 압축을 풀고 실행한다.
  2. **쓰기 불가 테스트:** `C:\Program Files\Agent-Room`에 복사해 일반 사용자 권한으로 실행한다.
- **통과 기준:**
  - OneDrive 경로에서는 시작 화면 요약에 `⚠ OneDrive 동기화 폴더에서 실행 중입니다...` 경고가 표시된다.
  - 쓰기 불가 폴더에서는 `⚠ 현재 폴더에 쓰기 권한이 없습니다...` 경고가 표시된다.

### FR-5. 한글·공백 포함 경로 정상 기동
- **절차:**
  1. `C:\테스트 폴더\에이전트 룸`처럼 한글과 공백이 함께 들어간 경로에 압축을 풀고 `Agent Room.exe`를 실행한다.
  2. 기본 폴더 그대로 **Agent Room 열기**를 누른다.
- **통과 기준:**
  - 허브(`http://127.0.0.1:4317`)가 정상 기동되고 `local/rooms.db`와 `local/hub.json`이 깨짐 없이 생성된다.

### FR-6. 허브 강제 종료 후 WebView2 상단 `⟳` 재기동 버튼 (`launcher.cs` · `index.html`)
- **절차:**
  1. `S1`(앱 창 정상 기동 상태)에서 WebView2 앱 창을 열어 둔 채, 작업 관리자에서 `hub.cjs`를 실행 중인 `node.exe`를 강제 종료한다.
  2. 앱 창 상단 `⬆` 버튼 옆의 **`⟳` (허브 재기동)** 버튼을 클릭하고 확인을 누른다.
- **통과 기준:**
  - 허브가 완전히 꺼진 상태에서도 `launcher.cs`(`RestartHubFromWindow`)가 새 `node.exe hub.cjs`를 숨김 프로세스로 기동하고 `/health` 응답 후 화면을 자동 새로고침한다.
  - 새 콘솔 창이 화면에 뜨지 않으며, 재기동 후 방 목록과 대화가 정상 표시된다.

---

## 실행 증거 기록 양식 (VM 수행 시 채움)

| ID | 실행 일시 | VM OS 빌드 | 결과 (통과/실패/미검증) | 화면 단계 · 실패 메시지 · 관련 로그 (`update.log`, `hub-errors.log` 등) |
|---|---|---|---|---|
| FR-1 | 2026-12-09 | 10.0.26300.0 | 통과 | `v1.0.93` 공식 ZIP SHA-256(`b4784c3d...adddb5c8`) 검증 후 `%TEMP%\Temp1_Agent-Room-v1.0.93-Windows.zip\Agent-Room\Agent Room.exe` 단독 실행 시 `Agent Room - 압축 해제 필요` 팝업(`start.ps1 파일을 찾을 수 없습니다...`) 즉시 표시 확인 (`E:\VMs\shots\s17.png`) |
| FR-2 | 2026-12-10 | 10.0.26300.0 | 통과 | `v1.0.108` Edge 실다운로드(`ZoneId=3`) 압축 해제 후 `Agent Room.exe` 실행 시 Windows SmartScreen `"Windows의 PC 보호"` 경고(`24152d40-image.png`) → `추가 정보 → 실행` 통과. 이후 `Agent Room 열기` 시 `webview2\Microsoft.Web.WebView2.WinForms.dll`의 잔여 `Zone.Identifier` 때문에 `.NET Framework` `0x80131515`(`agent-room-launcher-error.log`)로 무창 종료되는 실기 결함 발견 → `launcher.cs`(`UnblockSdk`+브라우저 폴백)·`start.ps1` 수정·재빌드 후 동일 MOTW 폴더에서 `Zone.Identifier` 해제 및 `Agent Room` WebView2 창 정상 기동 확인(`fr2_fixed.json`, `fr2_fixed_open.png`) |
| FR-3 | 2026-12-09 | 10.0.26300.0 | 통과 | Node 미설치 상태에서 `Node.js 없음 (24+ 필요)` 및 `Agent Room - Node.js 24+ 필요` 팝업 → Edge `nodejs.org/ko` 열림 확인 (`s24~s27.png`). `node-v24.24.0-x64.msi` 설치 직후 재부팅/`explorer.exe` 재시작 없이 즉시 재실행 시 `Node.js v24 ✓` 감지 및 WebView2 앱 창(`채팅방을 선택하세요`) 정상 기동 확인 (`s37~s39.png`) |
| FR-4 | 2026-12-09 | 10.0.26300.0 | 통과 | `C:\Users\tester\OneDrive\Agent-Room`에서 `⚠ OneDrive 동기화 폴더에서 실행 중입니다...` 경고 확인 (`s42.png`), `icacls` 쓰기 차단 폴더(`C:\ROTest\Agent-Room\app`)에서 `⚠ 현재 폴더에 쓰기 권한이 없습니다...` 경고 확인 (`s43.png`) |
| FR-5 | 2026-12-09 | 10.0.26300.0 | 통과 | `C:\테스트 폴더\에이전트 룸\Agent-Room`에서 앱 창 정상 기동(`s46.png`) 및 `app\local\rooms.db`, `app\local\hub.json` 생성 `True` 확인 (`s47.png`) |
| FR-6 | 2026-12-09 | 10.0.26300.0 | 통과 | `S0+Node`에서 `v1.0.93` WebView2 창을 연 뒤 `node.exe`를 강제 종료(`앱 서버에 다시 연결하는 중이에요...`, `s52.png`)하고 `#side-foot`의 `⟳`(`#hub-restart-btn`) 클릭 → 확인 창(`Agent Room 허브를 지금 재기동할까요?`, `s55.png`) 승인 시 새 콘솔 창 없이 허브가 재기동·재연결되고 안내 배너가 사라짐을 확인 (`s56~s57.png`) |

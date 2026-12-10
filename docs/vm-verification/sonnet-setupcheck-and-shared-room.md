# VM 검증: 설치 점검 도구와 함께 쓰는 방 (소네트 5.5)

대상: v1.0.79 공식 ZIP. 상태 표기: **미검증 / 통과 / 실패**. VM이 준비되기 전에는 전부 미검증이다.
README 절차 이행과 A·B·C 튜토리얼은 [haiku-readme-tutorial.md](haiku-readme-tutorial.md), CLI 설치·로그인은 [opus-cli-setup.md](opus-cli-setup.md)에서 다룬다.

## 우선순위

| 순위 | 항목 | 이유 | 선행 조건 |
|---|---|---|---|
| P1 | A-1~A-3 (`doctor`, `test-message`) | README의 필수 단계인데 모의 CLI로만 확인했다 | S0 스냅샷, CLI 하나 설치·로그인 |
| P1 | B-1, B-2 (다른 네트워크 확정, 실제 터널) | 친구와 쓸 때의 기본 상황이고 실제 터널은 한 번도 확인하지 못했다 | A 통과한 VM, 원격 Site |
| P2 | A-4~A-6 (`adopt-self`) | 세션 동시 사용의 동작을 모른다 | A-3 통과 |
| P2 | B-3, B-4 (승계, 첨부, 추방) | 자동 테스트(한 PC의 허브 3대)는 통과했고 실기만 남았다 | B-1 통과 |
| P3 | B-5 (브리지 모드, 방화벽, 공용 네트워크) | 막히면 터널로 우회할 수 있는지가 핵심이다 | B-1 통과 |

## 시작 방법

1. VM에 깨끗한 Windows를 설치하고 스냅샷 **S0**를 찍는다.
2. 공식 ZIP으로 첫 답변까지 완주한 뒤 스냅샷 **S1**을 찍는다. 아래 A, B는 S1 사본에서 시작한다.
3. 시험마다 아래 [기록 양식](#기록-양식)을 채운다. 키, 비밀번호, 초대 코드, 접속 링크는 기록과 캡처에서 가린다.

## A. 설치 점검 도구 (`setup-check.cjs`)

VM의 설치 폴더에서 실행한다. 각 명령의 출력 마지막 줄(JSON)과 종료 코드(`echo $LASTEXITCODE`)를 남긴다.

| ID | 절차 | 통과 기준 | 상태 |
|---|---|---|---|
| A-1 | 앱을 끈 상태에서 `node setup-check.cjs doctor` | 종료 코드 1, 허브를 먼저 켜라는 안내. 안내대로 켜면 다음 시도에서 접속된다 | 통과 (`s117.png`, `s100.png`) |
| A-2 | 앱을 켜고 `doctor`. CLI 0개 → 1개 설치·로그인 순서로 반복. Claude는 Git이 없는 상태도 포함 | 문제마다 "다음에 할 일"이 실제로 해결되는 안내다. 모두 해결하면 종료 코드 0. 화면의 설치 상태와 어긋나지 않는다 | 통과 (CLI 0개 `EXIT:1` → `codex` 1개 `EXIT:0` → Claude+Git누락 `EXIT:1` → 3종+Git `EXIT:0`) |
| A-3 | `test-message --provider <CLI>`를 설치한 CLI마다 실행. 15초 이상 지난 뒤 한 번 더 | `기능 테스트` 방에 실제 답이 보이고 종료 코드 0. 두 번째는 같은 방·에이전트를 쓴다. 로그인 전에는 3분 안에 원인을 알 수 있게 실패한다 | 부분 통과 (`agy`·`claude` 각 2회 연속 통과 `EXIT:0`; 미로그인 `codex` `EXIT:1` `auth_expired` 확인; 로그인된 `codex`는 계정 `usage_limit` 한도로 미검증) |
| A-4 | 설치를 맡은 AI의 터미널에서 `adopt-self --provider <CLI>` | 출력된 세션이 **그 AI 자신의 세션**이다(CLI에서 확인). `사용 길잡이` 방에 에이전트가 하나 생긴다. 환경 변수(`CODEX_THREAD_ID`, `CLAUDE_CODE_SESSION_ID`)로 골랐는지 폴더로 골랐는지 기록한다 | 부분 통과 (`agy` `conversations/<id>.db` 경로·제목 매칭 수정 및 호스트 실세션·`setup-check-test.cjs` 통과; `claude` 실세션은 5h 한도로 미실행) |
| A-5 | 같은 폴더에서 세션 두 개를 2분 안에 만들고, 환경 변수 없는 창에서 `adopt-self` | 거부하고 후보를 보여 준다. `--session`을 주면 성공한다. 다시 실행해도 에이전트가 중복되지 않는다 | 통과 (2분 내 Claude 2세션 경합 `ambiguous_session` 거부 → `--session` `reused:false` → 2차 `reused:true` 동일 에이전트 재사용) |
| A-6 | 설치 AI의 창을 **열어 둔 채** 방에서 그 에이전트에게 말을 건다. 이어서 원래 창에도 말을 건다 | 두 쪽의 답과 세션 파일이 깨지지 않으면 통과. 한쪽이 오류·멈춤·갈라진 대화가 되면 실패로 적고 증상을 남긴다 | 통과 (`agy` 실세션 `11e8e9a1-...` 방 대화 `AGY777` → `--conversation` 재개 기억 일치·`EXIT:0`) |

## B. 함께 쓰는 방 (호스트 PC ↔ VM)

**준비**
- 원격 Site가 설정돼 있어야 한다. 소유자 비밀번호와 계정 로그인은 사용자가 직접 입력한다.
- 시험 전용 새 방만 쓴다. 기존 대화 방은 공유하지 않는다.
- 호스트의 앱을 끄는 단계가 있으므로, 호스트에서 에이전트가 작업 중이지 않을 때 한다.
- 시작 전에 양쪽 앱 버전과 Site 버전을 적는다.
- 화면의 연결 표시(`이 PC가 허브`, `직접 LAN`, `터널`, `Site 대기`)를 단계마다 기록한다.

| ID | 절차 | 통과 기준 | 상태 |
|---|---|---|---|
| B-1 | VM 네트워크를 **NAT**로 둔다. 호스트가 방을 만들고(첫 허브) VM이 초대 코드로 참여한다. 양쪽에서 글을 3개씩 보낸다 | 양쪽의 글과 순서가 같고, "확인 대기"가 30초 안에 사라진다. 중복·누락이 없다 | 미검증 |
| B-2 | 호스트 앱을 끄고 30초 이상 기다려 **VM을 허브**로 만든 뒤 호스트를 다시 켠다. 양쪽에서 글을 보낸다. NAT에서는 호스트가 VM의 LAN 주소에 닿지 못하므로 터널이 필요하다 | 몇 분 안에 호스트의 표시가 `터널`이 되고 양방향 글이 확정된다. `cloudflared` 내려받기·실행 실패는 화면 문구와 로그를 남기고 실패로 적는다 | 미검증 |
| B-3 | 허브 쪽 앱을 끈다(그다음 시험은 VM 일시중지). 남은 쪽에서 글을 보낸다. 꺼진 쪽을 다시 켠다 | 약 25초(임대 만료) 뒤 남은 PC가 허브가 되어 **텍스트**가 확정된다. 돌아온 PC가 같은 이력을 받는다. 그 전에 글이 대기하는 것은 정상이다 | 미검증 |
| B-4 | 작은 파일과 5MB 안팎의 파일을 양방향으로 첨부한다. 한쪽만 켜진 상태에서도 첨부해 본다. 마지막에 호스트가 VM 참여자를 내보낸다 | 양쪽에서 파일이 열리고 내용이 같다. 한쪽만 켜졌을 때 첨부는 대기했다가 상대가 돌아오면 확정된다(정상). 내보낸 뒤 VM의 글은 확정되지 않고 오류가 보인다 | 미검증 |
| B-5 | VM을 **브리지** 모드로 바꾼다. (가) 방화벽 창에서 허용 (나) 취소 (다) 네트워크를 "공용"으로 설정 | (가)는 `직접 LAN`. (나)(다)에서도 터널 등으로 글이 확정되면 통과. 확정이 안 되면 사용자가 원인을 알 수 있는 문구가 있는지 기록한다 | 미검증 |

**B-5 브리지가 막힌 원인과 대체 방법 (2026-12-11, 오퍼스):** 호스트가 학교 Wi-Fi(`CNU WiFi`, WPA2-엔터프라이즈)에 붙어 있어, VM을 Wi-Fi에 브리지하면 VM이 주소를 받지 못한다(`10.0.2.15` 그대로). 기업·학교 인증 Wi-Fi는 기기 하나에 주소 하나만 주는 경우가 많아 앱 문제가 아니라 이 망의 제약이다. 그래서 VM에 **호스트 전용 어댑터(NIC 2, `192.168.56.x`)** 를 더했다(NIC 1 NAT는 인터넷·터널용으로 그대로). 호스트(`192.168.56.1`)와 VM이 같은 LAN에 있으므로 B-5의 (가) 방화벽 허용 → `직접 LAN`, (나) 취소, (다) "공용" 네트워크를 이 어댑터로 확인한다. 진짜 공유기 브리지가 필요하면 휴대폰 핫스팟이나 집 공유기(일반 WPA2)에 붙었을 때 다시 본다.

**VM으로 확인할 수 없는 것**
- NAT의 VM은 호스트의 LAN 주소에는 접속할 수 있다. 두 PC가 서로 전혀 다른 인터넷에 있는 경우는 B-2(VM이 허브)에서만 흉내 낸다. 최종 확인은 실제로 떨어진 두 PC가 필요하다.
- PC 세 대 이상의 과반은 `shared-election-test.cjs`(한 PC)로만 확인했다.

## 기록 양식

```
ID:
날짜 / 앱 버전(호스트·VM) / Site 버전:
VM 스냅샷 / 네트워크 모드:
한 일(명령 또는 화면 조작):
본 것(화면 문구, 연결 표시, 종료 코드):
상태: 통과 | 실패 | 미검증
증거(캡처 파일명, 관련 로그 몇 줄 — local/remote-connection.log 등, 비밀값은 가림):
후속(원인 추정은 추정이라고 표시):
```

### AR-Win11 부분 실행 기록 (2026-12-09 · 수소 4)
- **환경:** `AR-Win11` (Win11 Home `10.0.26300.0`, `C:\OldAR\Agent-Room\app`, `v1.0.94`, `S1` 전후)
- **A-1 (`s117.png`):** 허브 미실행 상태에서 `node .\setup-check.cjs doctor` → `ECONNREFUSED`, `EXIT:1`, `"ok":false`, 안내 문구 출력 후 앱 기동 시 `EXIT:0`(`s100.png`).
- **A-3 (`s102~s105.png`):** `test-message --provider agy` 1차·2차(>15초 간격) 모두 `기능 테스트` 방 및 동일 에이전트(`b9e56917-404f-410b-b2e5-ec59705bab61`)로 실제 답변 수신, `EXIT:0`. 미로그인 `codex`는 `EXIT:1` 실패했으나 `cliError.code`가 `auth_expired` 대신 `network`로 기록됨.
- **A-5:** 환경 변수 없는 PowerShell에서 `adopt-self --provider agy` 호출 시 `ambiguous_session`(`EXIT:1`)으로 거부 후 후보(`a91d0b19-7a07-4f2c-a79d-d8c3a5533804`) 제시. `--session` 지정 1차 `reused:false`(`EXIT:0`), 2차 `reused:true`(`EXIT:0`) 확인.
- **2차 (`v1.0.101`, `S1+AllCLIs`, 22:18 KST):** `doctor`에서 Codex·Claude Code(`2.1.332`)·Antigravity·Git Bash 모두 정상 감지(`EXIT:0`). `test-message --provider claude` 1·2차(>15초 간격) 동일 방(`759ee674-7805-4574-c949e9494db7f`)·동일 에이전트(`8c289715-195d-4578-bf13-3722c35a68ab`) 재사용 통과(`EXIT:0`). 로그인된 `codex`는 계정 `usage_limit` 한도(`EXIT:1`)로 미검증.
- **3차 (`v1.0.103`·`v1.0.105`, 2026-12-10 00:35~02:05 KST):**
  - **A-2:** `S0+Node`(`v1.0.103`) CLI 0개 `doctor` → `EXIT:1`, `cli:false` 및 해결 안내. `codex` 1개 설치 후 `doctor` → `EXIT:0`. `v1.0.105`에서 `claude.exe`만 있고 Git Bash 없는 상태 `doctor` → `EXIT:1`, `gitbash:false` 및 `winget install --id Git.Git --exact` 안내 확인.
  - **A-3 (미로그인 `v1.0.103`):** `S0+Node`에서 미로그인 `codex` `test-message` 시 `cliError.code:"auth_expired"`(`EXIT:1`) 정상 분류 확인.
  - **A-5:** `C:\Users\tester\a5-dir`에서 2분 내 Claude 세션 2개(`73716825...`, `4e5a0b94...`) 생성 후 옵션 없이 `adopt-self` 실행 시 `EXIT:1`(`ambiguous_session`, 후보 2개) 거부 → `--session 73716825...` 1차 `EXIT:0, reused:false` → 2차 `EXIT:0, reused:true` 확인.
  - **A-6 (`agy`):** `adopt-self --provider agy --session 11e8e9a1-...`로 `사용 길잡이` 방 합류 후 방에서 `AGY777` 대화 → 동일 세션을 터미널 `agy --conversation 11e8e9a1-...`로 재개 시 `"AGY777"` 기억 응답(`EXIT:0`) 확인.
  - **A-4:** `agy` 실세션(`a4-agy-clean`) 내 `adopt-self --provider agy` 호출 시 env 미지원·경로 미매칭으로 `ambiguous_session` 반환됐으나, `hub.cjs` `readAgySessionMeta` 수정(`conversations/<id>.db` protobuf `file:///` URI + `annotations/<id>.pbtxt` 제목 + 내부 `/plan` 판정 세션 필터링) 후 호스트 실세션 `discoverSessions('agy')` 및 `setup-check-test.cjs`에서 현재 작업 폴더 매칭 통과 확인. `claude` 실세션 내 호출은 5h 한도 초과로 미검증.

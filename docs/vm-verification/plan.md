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
- `S1` (`b7f08662-6630-4585-a1b8-eca146661111`, 현재 기준): `C:\OldAR\Agent-Room` (`v1.0.94`) + Node.js `v24.24.0` + Antigravity CLI `1.5.27`(로그인 완료·첫 답변 수신 완료) + Codex npm 설치(미로그인)

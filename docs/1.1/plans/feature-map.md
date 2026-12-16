# 1.0 기능 승계표

1.0.153을 비교 기준으로 삼고 이후 긴급 수정은 M0에서 기준 커밋을 정할 때 추가한다. 표의 ID는 [담당 경로](../development/modules.md)다. 유지란 관찰 가능한 동작을 보존한다는 뜻이다. 통합·교체는 기존 진입점과 기록을 시험한 뒤 처리한다. **승인된 폐기 항목은 없다.**

| 기존 기능·대조할 파일 또는 시험 | 1.1 처리와 주 담당 | 보존할 결과 · 인수 사례 |
|---|---|---|
| 방·초대·멤버·호칭·설정 / db.cjs, user-label-test | 유지 A·M | 동명 작성자 구별, 기존 설정 보존 T09·T15 |
| 모델 등록·연결·환경 점검 / setup-check, cli-versions | 유지 R | 지원 여부와 오류 원인 표시 T21 |
| 일반 대화·인용·첨부·입력 / question-compose-test | 통합 M | 전송 재시도와 새 초안 보존 T09 |
| 회의·독립 의견·일괄 호출 / meeting-scope, meeting-participants-test | 유지 M·J | 명시 대상과 회의 종료·취소 보존 T07·T21 |
| 질문·승인·행동 제한 / approval_rules, approval_logs | 통합 M·A | 권한 검사, 오래된 승인 재사용 금지 T06·T11 |
| 조직·감독·작업 인계 / supervise-mode, handoff | 교체 W | 기존 관계 보존, 동료 요청 분리 T17·T20 |
| 자동 배정·한도 복귀·반복 호출 / limits, usage-budget, followup-limit-test | 통합 J·R | 적격자만 한 번 실행 T04·T07 |
| 세션·추론 강도·캐시·맥락 요약 / context-clip, session-rotate-test | 유지 R | 교체 거절 존중, 원문 참조 유지 T08·T21 |
| 직결·CLI·API·실행 중 정정 / codex-ipc, api-agent, live-steer-test | 통합 R·M | 정정 이후 이전 조건 실행 방지 T06·T10·T19 |
| 잠금·일시정지·임시 활성화 / wake-agent | 유지 R | 재시작 뒤 같은 방의 해당 작업만 복구 T08 |
| 대기·진행·중단 감시 / background-job-wait-test | 교체 J | 실제 실행 확인 후 복구 T02·T19 |
| MCP·대체 태그 / bridge, room-mcp-test | 통합 G | 동일 명령과 권한, 모호한 대상 거절 T05·T21 |
| 고정 메모·결정·계획·장단기 방 / project-ledger | 통합 D·Q | 원문 출처, 직접·추정 분리 T14·T18 |
| 체크리스트·작업 마감 / work-unit-test, work-integrity-test | 교체 W | 조건별 근거, 담당 세대 보호 T03·T05 |
| 공동 편집 보호 / git-guard | 유지 W | 충돌 범위 보호, 조사 턴 무관 변경 제외 T21 |
| 교차 검토·검증 재사용 / cross-review-test, verify-cache | 통합 V | 동일 조건만 재사용, 판정 누락 구분 T12 |
| 사용량·비용·모델 추천 / work-insights, model-stats-test | 유지 R·Q | 미수집·추정·실측과 실패 턴 구분 T21 |
| 현황판·정리·배포 근거 / status-board | 통합 Q | 합계 정확성, 선택 정리와 경고 T14 |
| PC·직결·사이트 및 공개 출력 / index.html, remote-site/page.html | 연결 P·B | 상태 일치, 공개 출력만 전달 T09·T10·T22 |
| 필독·푸시·원격 기기 / important-notice-test, remote-devices-test | 유지 N | 공유 철회 반영, 중복 알림 방지 T11·T21 |
| 원격 인증·공유·터널 / remote-request-security, shared-tunnel | 유지 A·N | 비공개 자료와 명령 권한 보호 T11 |
| 다중 PC·호스트 선출·복제 / node-mesh, shared-* | 통합 N·A | 이전 호스트 쓰기 거절 T16 |
| 배포·자동 업데이트·점검 / updater, scripts/release.ps1 | 유지 L·I | 설치와 사이트 버전 따로 확인 T13 |
| 기존 방·대화·이력 / db.cjs | 보존 X | 과거 작업 미재실행, 복구 대조 T15 |

## 누락을 찾는 절차

M0에서 I와 T가 고정한 버전의 도구 목록, 태그, 설정, PC·휴대폰 진입점, DB와 배포 시험 목록을 추출한다. 각 항목에 위 표의 행, 기존 시험 또는 수동 확인법, 대상 연결, 결과와 차이를 기록한다. 이 표는 기능군 기준이며 개별 항목 전수 대조는 T21에서 수행한다. 미분류·임의 삭제·대체 경로 없는 필수 기능은 전환 전에 해소한다.

1.2에 넘기는 것은 화면 배치와 조작 흐름의 전면 재설계다. 1.1의 필수 조작 누락, 데이터 오류, 접근 범위 문제를 디자인 후속 작업으로 미루지 않는다.

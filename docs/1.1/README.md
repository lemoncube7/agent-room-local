# Agent Room 1.1.x 개발 기준서

**목표 아키텍처 · 2026-12-17**

이 문서 세트는 1.1.x가 완성됐을 때 지켜야 할 동작을 현재형으로 쓴다. 구현 여부는 [인수 시험과 증거](development/acceptance.md)로 판별한다. [1.0.x 운영 구조](../../ARCHITECTURE.md)와 [긴급 수정 목록](../stabilization-1.0.md)은 독립적으로 유지한다.

**핵심 약속** — 한 에이전트의 답변이 끝나도 맡긴 일이 유실되지 않는다. 다른 사람이 이어받아도 이미 끝낸 부분을 반복하지 않는다. 사용자는 지금 필요한 결정과 결과를 한눈에 본다.

**사용자가 개선 방향을 꺼낸 턴에 별도 요청 없이 [결정 기록](decisions/README.md)에 남긴다.** “해야겠네. 그렇지?”처럼 의견을 묻는 말에도 구체적인 요구가 담길 수 있다. 이후 적용 범위가 정해지면 같은 기록과 관련 계획을 갱신한다.

## 버전 경계와 작업 배정

**1.1.x에서 내부 구조를 교체하고 1.2.x에서 UI를 전면 개편한다.** 기존 화면과 도구가 같은 상태를 읽고 필수 조작을 수행하는 것까지 1.1의 책임이다. [승계표](plans/feature-map.md)에서 기존 기능을 찾고 [개발 순서](plans/build.md)에서 선행 조건과 등급을 확인한 뒤 [파일 담당표](development/modules.md)에서 편집 범위를 정한다.

## 어디부터 읽는가

| 바꾸려는 동작 | 먼저 읽을 문서 | 함께 확인할 경계 | 인수 시험 |
|---|---|---|---|
| 제품의 목적과 사용 범위 | [사용 사례](product/scope.md) | [사용자 안내](user-guide/guide.md) | T01, T02, T12 |
| 전체 구성과 쓰기 권한 | [시스템 구조](architecture/overview.md) | [권한과 원격](architecture/access.md) | T05, T11, T16 |
| 데이터 저장 및 연결 | [데이터 모델](architecture/data.md) | [공통 계약](contracts/protocol.md) | T03, T05, T10 |
| 완료·취소·수정·병렬 작업 | [상태 전환](architecture/workflow.md) | [다음 턴 판정](architecture/continuation.md) | T01–T06 |
| 판정 AI·위임·복귀 | [다음 턴 판정](architecture/continuation.md) | [실행과 한도](architecture/runtime.md) | T02–T08 |
| 대화·입력·실시간 표시 | [메시지](architecture/conversation.md) | [화면과 조회](architecture/views.md) | T09–T11 |
| 검토·결과 전달·배포 | [검증과 전달](architecture/verification.md) | [상태 전환](architecture/workflow.md) | T12–T14 |
| 기존 방 이전·복구 | [전환 절차](development/migration.md) | [개발 순서](plans/build.md) | T15–T16 |
| 조직 밖 카드·검증 의뢰 | [조직과 카드](architecture/organization.md) | [공통 계약](contracts/protocol.md) | T17, T20 |
| 사용자 방향 기록 | [결정 원칙](decisions/README.md) | [데이터](architecture/data.md) | T18 |
| 장애·재시작·인계 | [복구](architecture/recovery.md) | [실행](architecture/runtime.md) | T05, T07, T19 |
| 기능 승계·기존 화면 | [승계표](plans/feature-map.md) | [조회](architecture/views.md) | T21–T22 |
| 어떤 결정을 바꾸려는가 | [결정 기록](decisions/README.md) | [기존 정책](../architecture/08-decisions.md) | 영향받는 모든 사례 |

## 시작하는 순서

1. 첫 구현은 [개발 순서](plans/build.md)의 M0과 M1을 따른다. 모델 호출 없이 T02가 끝까지 이어져야 한다.
2. 자기가 맡은 행의 문서와 관련 계약만 읽는다. 규격을 바꾸면 생산자와 소비자가 함께 확인한다.
3. 판정 모델의 답변, 실행 기록, 화면 표시는 각각 다른 증거다. 시험 결과에는 대상 버전과 확인한 경로를 남긴다.
4. 새 정책은 결정 기록에 근거와 적용 범위를 먼저 남긴다. 기존 1.0.x 운영 코드를 이 문구만으로 바꾸지 않는다.

이전 [단일 초안](../architecture-1.1.md)은 논의 배경이다. 1.1.x 구현 시 이 문서 세트의 도메인 규칙과 공통 계약을 기준으로 한다. 충돌 시 공개 범위와 사용자 승인 조건을 보존하고 계약을 먼저 정정한다.

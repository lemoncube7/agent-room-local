> [1.1.x 목표 명세](../README.md) · 구현 여부는 [인수 시험](../development/acceptance.md)에서 별도로 확인한다.

# 데이터 모델과 일관성

개발자는 우선 **Agent, Room, Message, Request, Task, Execution, Artifact, Verification, Release, Event**의 열 가지 개념으로 흐름을 읽는다. Agent는 방의 Member로 참여하고 Release는 개발 프로젝트에서 사용하는 전달 묶음이다. M1에서는 방 하나와 가짜 에이전트로 시작하며 검증·배포 서비스를 미리 만들 필요가 없다.

아래 이름은 관계와 보존해야 할 사실까지 나타낸다. 각각에 전용 테이블이나 모듈이 필요하다는 뜻은 아니다. 예를 들어 Criterion은 처음에는 요청 안의 조건 목록으로 표현할 수 있다. 단, 재시작 후 판정 복구와 명령 중복 방지는 M1부터 보장한다. 모든 영속 객체에 소속 범위, 안정적인 ID와 생성 시각을 둔다. 변경 가능한 객체에는 증가하는 revision을 쓴다. 표시명과 로컬 메시지 번호는 전역 식별자가 될 수 없다.

| 개체 | 필수 관계와 제약 |
|---|---|
| Room, Member | 참여자는 방 단위 권한과 사용자 잠금 보유. 에이전트 계층은 선택이며 순환 금지 |
| Project, Decision | 프로젝트에 여러 요청을 연결한다. 새 결정은 대체한 결정과 근거를 참조한다 |
| Message, RequestSource | 메시지와 요청은 다대다. 원문·추가 조건·정정·취소의 출처와 접근 범위를 보존한다 |
| Request, Criterion | 요청마다 버전이 있는 필수·선택 조건을 가진다. 조건 철회와 충족을 구분한다 |
| Task, TaskCriterion, Dependency | 여러 작업이 한 조건을 충족할 수 있다. 한 작업의 변경 책임자는 동시에 한 명이다. 선행 조건은 순환할 수 없다 |
| Assignment, Execution | 담당 이력은 세대별 보존. 실행 재시도는 새 ID와 기존 목적을 참조한다 |
| DecisionJob, Wait | 미판정 범위, 다음 판단 주체, 사유, 이벤트와 재확인 시각을 저장한다 |
| ArtifactVersion, Evidence | 결과물은 불변 버전으로 저장한다. 근거는 조건·출처·검증 범위와 다대다로 연결한다 |
| Verification | 대상 버전, 범위, 방법, 판정자와 결과를 함께 기록한다 |
| DeliveryBatch, TargetReceipt | 하나의 전달 묶음이 여러 버전을 담고 환경마다 별도 수신·설치 결과를 갖는다 |
| CommandReceipt, Event, Outbox | 중복 명령 결과, 확정된 변경 이력, 외부 전달 대기를 분리한다 |

## 저장 시 검증할 관계

아래는 논리 제약이다. 같은 방 안의 참조는 roomId까지 일치해야 한다. 다른 방으로 전달할 때는 접근 가능한 별도 사본이나 승인된 참조를 생성한다.

| 대상 | 필수 값과 중복 방지 기준 | 충돌 처리 |
|---|---|---|
| 조건 | requestId, criterionId, version, required, state, sourceIds | 정정으로 버전 증가. 변경 전 근거는 당시 버전으로 조회 |
| 카드 | taskId, requesterId, targetMemberId, purpose, criterionIds, state, revision, recheckAt | 열려 있는 동일 작업·목적·대상 중복 방지. 수락 대기에는 재확인 시각 필수 |
| 담당 | taskId, assignmentEpoch, ownerId, startedAt, endedAt | 종료되지 않은 담당은 작업당 최대 한 명. 교체와 이전 예약 회수를 함께 저장 |
| 판정·예약 | requestId, criterionVersions, purpose, assignmentEpoch, attempt, state | 같은 조건 묶음·목적·담당 세대에 유효한 예약은 하나. 새 시도는 이전 종료 후 생성 |
| 실행 | taskId, executionId, assignmentEpoch, attempt, connectionId, state | 실행 연결과 담당 세대 불일치 시 결과 이력만 보존 |
| 사용자 결정 | scopeId, decisionId, sourceIds, topic, status, revision, appliesTo, excludedFrom | 동일 출처와 주제의 중복 반영 금지. 최신 버전에 정정 이력을 추가 |
| 검증·전달 | artifactVersionId, scope, verifierId 또는 targetId, observedAt, outcome | 버전·환경이 다른 근거를 합쳐 통과시키지 않는다 |
| 명령·이벤트 | actorId와 commandId, 본문 해시, eventId, position | 명령 키는 방·행위자별 유일. 사건 위치는 방별 단조 증가 |

사용자 결정의 상태는 후보·확정·보류·철회로 둔다. 적용 버전 미정은 빈 값으로 보존한다. 사용자 결정과 다음 행동을 고르는 DecisionJob은 서로 다른 기록이다. 문서 반영 상태(대기·저장 확인·실패)와 저장 위치·버전을 별도로 둔다. 허브 저장과 파일 쓰기는 원자적으로 묶이지 않으므로 재시도 전에 해당 결정 ID와 버전의 실제 기록을 확인한다.

## 쓰기와 읽기

1. 사용자·방·작업 접근 권한을 확인한다. 동일 주체의 동일 명령 키와 본문이면 이미 기록한 결과를 권한 재확인 후 반환한다. 본문이 다르면 충돌이다.
2. 최신 revision, 담당 세대, 호스트 세대, 전환 조건을 검사한다. 수정과 이력, 필요한 다음 행동, 명령 영수증을 함께 커밋한다. 중간 실패 시 전부 롤백한다.
3. 보낼 항목을 기한부로 점유하여 실행한다. 처리자가 죽으면 이전 시도의 실제 결과를 먼저 조회한다. 외부 실행을 한 번만 보장할 수 없다면 무조건 재전송하지 않는다.
4. 읽기 모델은 원본에서 재구성한다. 지연 시 마지막 반영 위치를 표시하고 최신 원본으로 변경 가능 여부를 다시 검사한다.

## 근거의 유효성

근거에는 사용자 원문, 실제 산출물, 시험 결과, 수신 확인처럼 확인 가능한 참조를 둔다. 직접 연결, 추정, 미확인을 구분한다. 파일명이 비슷하거나 같은 요청에 함께 있었다는 사실만으로 버전과 완료를 확정하지 않는다. 일부 조건이 바뀌면 해당 조건 및 종속 근거만 다시 평가한다. 다른 방의 자료를 옮길 때는 공개 권한이 확인된 새 참조를 만든다.

예를 들어 보고서 본문 v2와 표 v1로 합본 v3을 만들었다. 표 v2가 생기면 합본과 표 검증은 다시 평가한다. 변경과 무관한 본문 교정은 유지한다. 사용자가 이미 받은 합본 v3의 전달 이력도 남긴다.

> [1.1.x 목표 명세](../README.md) · 구현 여부는 [인수 시험](../development/acceptance.md)에서 별도로 확인한다.

# 공통 계약 v1

1.1.x 모듈이 공유하는 논리 계약이다. 아래 JSON은 구현과 시험에 사용할 예시다. 기존 운영 API의 실제 요청 형식을 설명하지 않는다. 전송 방식과 무관하게 같은 권한 검사와 중복 방지 규칙을 적용한다.

## 명령

항상 필요한 필드는 schema, commandId, roomId, type, targetId, payload다. 기존 객체 변경에는 expectedRevision을 요구한다. 담당자의 쓰기에는 assignmentEpoch, 공유 방 쓰기에는 hostEpoch가 필요하다. 행위자는 인증된 연결에서 결정하며 클라이언트가 선언한 역할을 신뢰하지 않는다.

```json
{
  "schema": 1, "commandId": "cmd-17", "roomId": "room-a",
  "type": "execution.finish", "targetId": "E1", "expectedRevision": 2,
  "assignmentEpoch": 4, "hostEpoch": 1,
  "payload": {
    "taskId": "T-cost", "requestId": "R1", "outcome": "ended",
    "evidence": [{"criterionId": "C1", "artifactVersionId": "V1"}],
    "finalMessageId": "M8"
  }
}
```

이 표는 주요 명령의 책임을 요약한다. 카드 응답과 사용자 결정 기록을 포함한 입력 및 권한은 다음 절을 따른다.

| 명령 | 호출 주체 | 성공하면 남기는 것 |
|---|---|---|
| message.send | 승인된 발신자 | 수신 범위가 있는 메시지, 필요한 응답 의무 |
| request.revise / request.cancel | 권한 있는 요청자 | 조건 버전, 영향받는 예약 무효화 |
| task.delegate / task.reassign | 의뢰 또는 배정 권한자 / 감독 | 수락 대기 카드, 별도 작업 또는 새 담당 세대 |
| execution.finish | 현재 실행 연결 | 종료 기록과 다음 판정 의무 |
| decision.apply | 배정 모듈 | 조건별 예약·대기·차단 또는 검증된 완료 |
| verification.submit | 지정 검증자 | 지정 시도와 버전의 판정 |
| delivery.observe | 허용된 확인자 | 대상 환경의 관측 시각과 버전 |

동일 방·주체·명령 키에 동일한 내용이면 원래 영수증을 반환한다. 성공 응답에는 commandId, targetId, revision, eventIds를 둔다. 키 재사용과 본문 불일치는 KEY_CONFLICT, 오래된 상태는 STALE_REVISION, 담당이나 호스트 교체는 STALE_EPOCH, 권한 부족은 FORBIDDEN, 허용되지 않은 전환은 INVALID_TRANSITION이다. 충돌 시 최신본을 다시 읽어 의도를 확인한다. 권한 오류에는 타 방 정보나 비공개 본문을 넣지 않는다.

## 기능별 입력과 결과

아래 명령은 위 공통 필드에 더해 payload에 필요한 최소 입력을 정의한다. 생성 시 targetId는 새 객체의 안정적인 ID다. 변경 시 기존 객체를 가리킨다. 참조 대상은 서버에서 다시 조회한다. 표의 사건은 저장 후에만 발행한다.

| 명령 | 필수 입력 | 성공 사건 | 거절 또는 보류 예 |
|---|---|---|---|
| message.send | body, audience, purpose, sourceRefs | message.accepted | 수신 범위 위반 |
| request.revise / request.cancel | sourceId, 변경 조건 목록 또는 취소 사유 | request.revised / request.cancelled | 이전 버전의 정정 |
| task.delegate | requestId, criterionIds, instructionRef, targetMemberId, doneWhen, dependsOn | card.offered 또는 task.assigned | 의존 순환, 직접 배정권 없음은 의뢰 가능 여부 검사 |
| card.respond | taskId, choice(accept 또는 decline), 거절 시 reason | task.assigned / card.declined | 이미 수락·만료된 카드 |
| task.reassign | targetMemberId, remainingCriteria, evidenceIds, reason | assignment.changed | 감독 권한 부족, 이전 담당 세대 |
| execution.finish | taskId, requestId, outcome, evidence, finalMessageId(답변 없으면 null) | execution.ended | 다른 실행 연결 |
| decision.apply | 아래의 판정 제안, 기준 사건과 요청 버전 | decision.applied | 철회된 조건, 중복 목적 |
| direction.record | sourceId, topic, status, appliesTo, excludedFrom, 이전 기록이 있으면 baseRevision | direction.recorded | 비공개 원문 접근 불가, 이미 정정된 근거 |
| verification.submit | attemptId, artifactVersionId, scope, outcome, evidenceIds | verification.submitted | 검증자 교체 또는 잘못된 버전 |
| delivery.observe | artifactVersionId, targetId, observedAt, outcome, receiptRef | delivery.observed | 확인 권한 없음, 대상 환경 불일치 |

card.respond는 지정 수신자 또는 허용된 수락 정책만, direction.record는 해당 범위의 기록 권한자만 호출한다. 제안의 확정에는 사용자 근거가 필요하다. direction.record의 성공은 허브 저장을 뜻한다. 별도 문서에 쓰는 경우 저장 확인까지 추적한다. 의뢰 요청이 잠금을 풀거나 실행 승인을 대체하지 않는다.

오류 응답은 commandId, code, retryable과 공개 가능한 사유를 담는다. 규격 누락은 INVALID_INPUT, 버전 충돌은 STALE_REVISION, 세대 불일치는 STALE_EPOCH, 순환·만료는 INVALID_TRANSITION, 접근 위반은 FORBIDDEN이다. 새 의도는 새 키를 쓰고 전송 실패의 재시도는 같은 키를 쓴다.

## 화면과 도구의 읽기 계약

조회에는 roomId, 필터, 선택한 객체 ID, 선택적 cursor를 전달한다. 응답에는 asOf, position, items, nextCursor를 둔다. 필터 적용과 집계 전에 권한을 검사한다. 같은 사건 위치에서 PC·휴대폰·도구의 허용 범위가 같다면 아래 값이 같아야 한다.

- 요청 상세는 requestId, revision, state, criteria, taskIds, evidenceRefs, nextActions를 포함한다. 목록 항목은 필요한 부분만 반환하고 상세 참조를 남긴다.
- 작업은 taskId, state, activity, ownerId, assignmentEpoch, dependencies, waitReason, recheckAt을 반환한다. 대기하지 않을 때 대기 필드는 null이다.
- 결과물은 artifactVersionId별 판정과 대상별 설치·관측을 분리한다. 기록이 없으면 미확인이다.
- 공개 출력 조각은 executionId, messageId, index, text로 정렬·중복 제거한다. 조각이 빠지면 임시 상태로 두고 확정 messageId의 전체 본문으로 교체한다. 조각은 명령으로 처리하지 않는다.

## 확정 이벤트와 전달

```json
{
  "schema": 1, "eventId": "ev-42", "roomId": "room-a", "position": 42,
  "type": "execution.ended", "subjectId": "E1", "revision": 3,
  "causeId": "cmd-17", "requestId": "R1", "audience": "participants",
  "at": "2026-12-16T12:00:00Z", "data": {"decisionJobId": "J1"}
}
```

확정 이벤트는 방 안의 증가하는 위치와 고유 ID를 가진다. 재발행은 동일 ID를 쓴다. 구독자는 권한이 확인된 불투명 커서로 재개하며 비공개 이벤트의 존재를 노출하지 않는다. 커서가 만료됐으면 허용된 최신 스냅샷부터 다시 시작한다. 작성 중 공개 출력은 별도의 임시 전달이며 영속 명령이 아니다.

## 판정 제안과 적용

```json
{
  "schema": 1, "decisionJobId": "J1", "roomId": "room-a",
  "requestId": "R1", "requestRevision": 5, "basisEventId": "ev-42",
  "satisfied": [{"criterionId": "C1", "evidenceIds": ["V1"]}],
  "next": [
    {"criterionIds": ["C2"], "action": "resume", "agentId": "A1",
     "purpose": "compare-time", "reason": "같은 자료에서 이동 시간 확인 가능"},
    {"criterionIds": ["C3"], "action": "wait", "purpose": "recommend",
     "until": "criterion:C2:fulfilled", "recheckAt": "2026-12-16T12:05:00Z",
     "reason": "이동 시간 확인 후 추천"}
  ]
}
```

- 제안에는 [다음 행동 표](../architecture/continuation.md)의 값만 허용한다. 실행·위임에는 적격 대상, 대기에는 해제 조건과 재확인 시각, 질문에는 질문 대상과 필요한 정보, 차단에는 해제 방법을 요구한다. 예시 시각은 기본 대기 정책을 정하지 않는다.
- 허브가 만족 근거, 미충족 필수 조건 전체의 연결, 최신 기준과 승인 상태를 다시 확인한다. 누락되거나 해석 불가능한 제안은 미판정으로 남긴다. 모델이 직접 상태를 기록하지 않는다.
- 중복 실행의 기준은 방, 작업, 조건 버전과 범위, 목적, 필요한 독립 검토 슬롯이다. purpose는 허브가 기존 작업 목적에 대응시킨 값이다. 자유 문구 차이로 동일 행동을 재예약하지 않는다. 정당한 재시도는 종전 시도 종료를 확인한 뒤 새 시도 번호를 얻는다.

## 호환성

필드 추가는 기존 의미를 유지할 때만 같은 schema를 쓴다. 알 수 없는 변경 명령과 필수 필드 누락은 거절한다. 구형 도구에서 대상 작업이 모호하면 명시적 재지정을 요구한다. 권한·승인·수신 범위를 구형 형식으로 보존할 수 없으면 안전하게 거절한다.

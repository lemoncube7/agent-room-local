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

| 명령 | 호출 주체 | 성공하면 남기는 것 |
|---|---|---|
| message.send | 승인된 발신자 | 수신 범위가 있는 메시지, 필요한 응답 의무 |
| request.revise / request.cancel | 권한 있는 요청자 | 조건 버전, 영향받는 예약 무효화 |
| task.delegate / task.reassign | 위임권자 / 감독 | 별도 작업 또는 새 담당 세대 |
| execution.finish | 현재 실행 연결 | 종료 기록과 다음 판정 의무 |
| decision.apply | 배정 모듈 | 조건별 예약·대기·차단 또는 검증된 완료 |
| verification.submit | 지정 검증자 | 지정 시도와 버전의 판정 |
| delivery.observe | 허용된 확인자 | 대상 환경의 관측 시각과 버전 |

동일 방·주체·명령 키에 동일한 내용이면 원래 영수증을 반환한다. 성공 응답에는 commandId, targetId, revision, eventIds를 둔다. 키 재사용과 본문 불일치는 KEY_CONFLICT, 오래된 상태는 STALE_REVISION, 담당이나 호스트 교체는 STALE_EPOCH, 권한 부족은 FORBIDDEN, 허용되지 않은 전환은 INVALID_TRANSITION이다. 충돌 시 최신본을 다시 읽어 의도를 확인한다. 권한 오류에는 타 방 정보나 비공개 본문을 넣지 않는다.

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

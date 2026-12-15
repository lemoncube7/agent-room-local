# SQLite 데이터베이스 (`db.cjs`, `local/rooms.db`)

- `rooms(id, name, memo, folder, work_mode, project, arch_docs)`: 방 목록. `work_mode`는 `'chat'` 또는 `'dev'`. `arch_docs`는 NULL이면 앱 설정을 따르고 0/1이면 방별 값이다.
- **방 작업 폴더 (`resolveRoomProject`, `defaultRoomFolder`):** `project`가 비어 있으면 처음 필요할 때 `<설치 위치>/workspaces/<YYYY-MM-DD>_<방이름>`을 만들어 저장한다. 날짜는 방의 첫 메시지 기준이다. 같은 이름이 있으면 `_2`, `_3`을 붙이고, 폴더 안의 `.agent-room-<id앞8자리>` 표시로 자기 폴더를 알아본다. 테스트용으로 `AGENT_ROOM_WORKSPACES`가 기본 위치를 바꾼다. 폴더 창의 **기본 폴더로 되돌리기**(`set_project`, `reset:true`)는 `project`를 비운 뒤 이 폴더로 돌아간다.
  - 의도: 비개발자가 첫 답변 전에 폴더를 고르지 않아도 되고, 방마다 파일이 섞이지 않게 한다. 예전의 앱 전역 폴더(`local/project.txt`)는 업데이트 후 처음 시작할 때 폴더가 비어 있던 기존 방에 한 번 복사한다(`migrateGlobalProjectToRooms`, `local/project-migrated.json`). 기존 방의 작업 위치가 조용히 바뀌지 않게 하려는 것이다. 업데이트는 배포 파일 목록만 바꾸므로 `workspaces/`는 지워지지 않는다.
- `members(id, room, name, state, parent, paused, role, sub_kind, position)`: 참여자.
  - `state`: `'human' | 'pending' | 'starting' | 'start_failed' | 'approved' | 'disconnected'`
  - `parent`: 서브에이전트의 부모 ID. `sub_kind`: `'resident'`(상주형) 또는 `'task'`(일회성).
- `cli_sessions(member, project, thread, provider, model, effort, permission_profile, last_cli_error, policy_version, ...)`: CLI 세션 정보, 마지막 오류(`usage_limit`, `auth_expired` 등), 적용된 `policy_version`.
- Windows에서 에이전트의 Codex CLI 대화를 열 때 `--no-daemon resume <thread>`를 사용한다. 데스크톱 앱에 포함된 CLI에서도 별도 백그라운드 서버 패키지 없이 기존 대화를 열기 위함이다.
- `messages(seq, room, author, request, body, created, recipient, remote_source, relay_root, retracted)`:
  - `recipient`: 1인 지정(`[[TO:이름]]`) 대상.
  - `remote_source`: `'direct'`(PC 직접 연결) 또는 `'site'`(Site 경유).
  - `relay_root`: 원 요청 `seq`. 인덱스 `messages_relay_root`가 있다(v1.0.138, 요청 #7502). 작업 카드·후속 호출 한도·단위 진행 확인이 이 열로 찾는데, 인덱스가 없으면 7천 건 DB에서 조회 한 번에 약 8ms씩 전체를 훑었다. `/state`는 카드마다 이 조회를 여러 번 해서 방 지정 없는 조회가 2.2초, 메인 방이 0.5초 걸렸고, 인덱스를 붙인 뒤 각각 0.07초와 0.04초가 됐다. 인덱스는 `relay_root` 열을 추가한 직후에 만든다(`db.cjs` `initDb`).
- `deliveries(seq, member, state, priority)`: 에이전트별 전달 상태(`queued`, `ranking`, `submitting`, `working`, `accepted`, `answered`, `context_only`, `context_seen`, `failed`, `coordination_wait`, `coordination_speaking`, `coordination_blocked`).
- `room_ranking(room, enabled, mode, main_member, judge_provider, judge_model, judge_effort, judge_prompt)`: 응답 모드(`broadcast` | `ranking` | `hierarchy` | `supervised`) 및 판정 설정.
- `supervise_questions(seq, room, worker, question, escalated, done)` · `supervise_trouble(key, room, fails, notified)`: 관리자 방의 일꾼 질문 전달과 막힘 알림(작업마다 한 번).
- `supervise_attach(room, worker, reason, since)`: 사용자에게 직접 붙인 담당(방마다 하나).
- `reply_plans.judge_note`: 대체 판정을 썼거나 기본 순서로 넘어간 이유.
- `reply_plans`, `coordination_turns`: 조율(`opinions`, `coordinating`, `ready`) 상태 및 라운드 순서. 이의(`[CHANGE]`·`[BLOCKED]`)가 있으면 최대 `COORD_MAX_ROUNDS`(6)라운드까지 다시 돈다(`hub.cjs`에서 기존 DB 기본값 3보다 우선).
  - 조율 발언은 각 에이전트의 **메인 세션을 읽기 전용 턴으로 이어서** 돈다(`runCodex(project, prompt, thread, …, {permission:'chat'})`, 웜 세션은 먼저 정리). Codex는 `exec resume`이 `--sandbox`를 거부하므로 `-c sandbox_mode="read-only"`를 쓴다. 아직 세션이 없는 에이전트만 일회성 호출(`rank:true`)로 대신한다. 프롬프트에 원 요청과 직전 방 메시지 12개(`recentRoomMessages`)를 넣고, 조율 메시지는 `storeCoordinationMessage`로 방의 다른 에이전트에게 `context_only` 전달을 만들어 다음 메인 턴에 보이게 한다. 실행을 맡지 않은 참여자의 원 요청 전달도 `context_only`로 남긴다.
- `remote_rooms(room, since)`, `remote_options`: 원격 공유 방 및 전체 자동 공유(`share_all`).
- `approval_rules`, `approval_logs`: 도구 실행 항상 허용 규칙 및 승인 로그.
- `handoff_tasks`, `handoff_history`: 작업 카드(id·owner·verifier·done_when·files·revision 등)와 그 변경 이력. 원격 Site(D1)에는 푸시용 `remote_push_key`(VAPID 서명 키), `remote_push_subscriptions`(구독)가 별도로 있다.
- `delivery_history`: **모든 메시지**에서 에이전트별 전달 상태가 바뀔 때마다 쌓이는 기록(대기 → 순위 판정 → 작업 중 …). 원격 메시지 전용이 아니다.
- `desktop_bindings`, `handoff_alerts`, `mesh_message_copy`: 데스크톱 바인딩, 작업 인계 알림, 다중 노드 메시지 동기화.
- **시작 시 DB 무결성 검사 (`hub.cjs`):** 허브 시작 직후 `PRAGMA quick_check`를 실행해 이상이 있으면 `startupDbIssue`에 원인을 기록하고 `/state`의 `dbIssue` 및 `diagnose`(`diagnoseNow`) 결과로 노출한다. (깨진 DB를 임의로 복구·삭제해 데이터를 잃는 대신 이유를 먼저 사용자에게 알리기 위함.)
- **DB를 열 수 없을 때:** SQLite가 손상 또는 잘못된 DB 형식을 보고하면 허브는 현재 실행의 오류 안내를 파일에 기록하고 종료한다. Windows 시작 화면은 그 실행에서 기록된 안내를 표시한다. 원본 DB를 보관한다.

> 상위 목차: [ARCHITECTURE.md](../../ARCHITECTURE.md)

- `agent_waits(member, room, kind, target, label, baseline, model, root, ready)`는 에이전트별 대기 조건 하나와 이벤트 감지 상태를 보관한다. 조건을 소비할 때에는 알림과 전달을 생성하고 대기 행을 삭제하는 작업을 한 트랜잭션으로 처리한다.

- `shared_room_links`는 로컬 방과 Worker 방을 연결하고 방 전용 키, 참가자·기기 ID, 적용 위치를 저장한다. 허브 응답에는 키를 포함하지 않는다. 협업 방에 연결하면 해당 방을 개인 원격 릴레이에서 제외한다.
- `shared_room_cursors(room,cursor)`와 `shared_room_events(room,seq,event_id,payload)`는 Worker 방별 재개 위치와 수신 이벤트를 저장한다. `shared-sync.cjs`는 한 페이지를 트랜잭션으로 기록하고 중복을 검사한다. 로컬 대화·전달 행과 마지막 적용 위치를 별도의 트랜잭션으로 반영하여 그 사이에 재시작하더라도 재개할 수 있다.
- `shared_room_outbox(room,request_id,payload)`는 동일 요청 ID로 자동 재시도하고 서버 응답을 확인한 뒤 해당 요청을 삭제한다.
## 토큰 사용량

`turn_usage`는 로컬 허브가 수집을 시작한 뒤의 실행 단위 기록이다. 방, 전달 메시지, 원 요청, 방의 답변 방식, 단계와 제공자를 저장하고 입력(`input`)·캐시 읽기(`cached`)·캐시 생성(`cache_creation`)·캐시 제외 순수 입력(`uncached_input`)·출력(`output`) 토큰과 도구별 컨텍스트 기여도(`tool_stats`)를 함께 기록한다. 수집 출처는 `usage_source`(`measured` 실측 · `estimated` 추정 · `uncollected` 미수집)로 구분하며, 사용량을 주지 않은 실행은 `NULL`·`uncollected`로 남긴다. 도구별 기여도(`calls`, `errors`, `inputChars`, `outputChars`, `estTokens`)는 입출력 문자 수 기반 `estimated` 추정치다.

PC 현황의 **토큰·전략**은 방 또는 전체 방을 집계하며, `roomUsageMetrics`는 모델별·도구별 집계와 미수집/추정 건수(`uncollectedRuns`, `estimatedRuns`)를 함께 반환한다. 요청 메시지와 작업 카드에서도 원 요청 기준으로 조회할 수 있다. 전략별 평균 토큰은 종료됐고 모든 기록이 계측된 요청만 사용하며, 종료 소요 시간과 교차 검토 결과도 표시한다. 비공개 요청은 전략 비교에서 제외한다. 기존 세션 누적값을 과거 요청에 소급 배분하지 않는다.

Codex app-server가 한 턴에 여러 차례 토큰 이벤트를 보내는 경우 첫 이벤트의 누적값과 증분으로 직전 턴까지의 기준을 구한다. 마지막 누적값에서 이 기준을 빼면 도구를 여러 번 호출한 턴도 합산할 수 있고 중복 이벤트를 다시 더하지 않는다. 누적값이 없는 실행은 미계측으로 남긴다.

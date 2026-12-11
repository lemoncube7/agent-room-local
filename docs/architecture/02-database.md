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
  - `relay_root`: 원 요청 `seq`.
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

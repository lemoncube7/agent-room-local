# 원격 접속, 직결 터널, Cloudflare 자동 설정, Web Push

## 원격 파일 다운로드

채팅에서 PC 파일 링크를 누르면 파일 이름과 크기를 먼저 조회한다. 10 MiB 이상은 사용자가 확인한 뒤 다운로드한다. 허브는 해당 방의 작업 폴더 안에 있는 일반 파일만 전송한다. 실제 경로를 확인해 외부를 가리키는 심볼릭 링크와 정션을 거부한다. 원격 Site는 기존 인증된 PC 직결 연결을 통해 파일을 받는다. (`hub.cjs`, `index.html`, `remote-site/page.html`)

- 협업 작업의 완료는 중계 스냅샷의 `jobs[].summarySeq`로 감지한다. Site는 방과 작업 ID를 D1에 기록해 같은 완료 알림의 중복 발송을 막고, 여러 PC의 스냅샷에서 작업 목록을 합친다. 발송 전에 기록하므로 푸시 서비스 호출이 실패하면 해당 완료 알림은 자동 재시도하지 않는다.
- **원격 작업 카드 (`remote-site/page.html` `renderRemoteJobs`):** PC와 같은 신용카드 비율 카드 격자다. 협업 작업(`snapshot.jobs`)과, 스냅샷에 `tasks`가 있으면 일반 작업 카드를 함께 보여 준다(현재 중계 스냅샷은 `tasks`를 보내지 않아 협업 작업만 보이며, `tasks`는 허브가 추가하면 자동으로 나타난다). 카드를 누르면 상세 시트(좁은 화면은 아래 시트, 900px 이상은 오른쪽 패널)가 열린다. 작업 중 칩을 누르면 항상 같은 시트에 그 에이전트의 실시간 출력(`progress.preview`)과 작업 기록 타임라인(`progress.activity`)을 보여 준다(에이전트 패널을 열지 않는다). PC의 파일 경로는 원격에서 열 수 없어 안내 문구만 보인다. ESC와 바깥 클릭으로 시트와 `<dialog>`가 닫히며(입력 중인 글이 있는 창은 ESC만), 규칙은 PC와 같다. Site 버전은 `release.json`의 `siteVersion` 1.0.34이다. 관리자가 맡겨 관리하는 방의 모드·관리자 선택과 일꾼 중간 보고 접기는 `siteVersion` 1.0.38부터다.

- **푸시 미리보기:** 답변·승인·질문 알림에 방과 항목 ID를 넣는다. 서비스 워커는 받은 미리보기를 별도 캐시에 보관하고 열린 화면에 전달한다. 화면은 먼저 Site 기록과 현재 승인·질문 상태를 조회해 실제 항목으로 교체한다. 미리보기는 채팅 조회 커서에 포함하지 않고 실제 승인·질문 조작도 서버 상태에서만 연다.

- **릴리스 Site 버전 검사:** 배포용 `remote-site/` 파일이 이전 앱 릴리스와 달라지면 `remote-site/release.json`의 `siteVersion`을 올려야 한다. 테스트 파일만 바뀐 경우는 제외한다.

- 원격 승인 카드의 요청에 저장 가능한 `rule`이 있으면 `항상 허용`을 표시한다. 해당 버튼은 `allow:true, always:true`를 보내며 Site와 PC 중계가 값을 보존한다. 허브는 해당 에이전트의 규칙만 저장한다. 규칙이 없는 요청에는 버튼을 표시하지 않는다.

- 원격 질문 카드는 선택지를 한 번 누르면 입력창에 채우고, 같은 선택지를 다시 누르거나 보내기를 눌러 전송한다. 자유 답변은 메인 입력창의 답변 모드에서 작성한다. 답변 모드를 취소하거나 방을 바꾸면 원래 방 초안을 복원한다. Site가 요청을 접수한 뒤 PC 처리 실패가 알려지면 카드와 질문 답변 초안을 복원한다.

- 원격 에이전트 패널은 채팅 헤더 아래 우측 플로팅 버튼으로 열고, 보기 전환과 일시정지·재개는 접근성 이름이 있는 아이콘을 쓴다. 손가락을 뗀 뒤에는 스와이프의 마무리 전환이 한 번만 실행된다.
- 원격 왼쪽 방 목록에서는 `새 룸 생성` 버튼과 Site 버전을 볼 수 있다. Worker는 기기 동기화 API와 같은 버전을 페이지에 넣으므로, 브라우저가 PC 직결로 전환해도 버전이 표시된다.

- 원격 화면의 연결 기록에는 관측한 PC 업데이트 진행 표시의 시작·종료도 저장한다. 원격 에이전트 패널은 이 기기에서 자세히/간결하게 보기를 선택한다.

- **대화 공유 링크:** 경유 호스팅을 켠 방 목록의 방 설정에서 공개 읽기 전용 링크를 만든다. 선택한 메시지까지 고정한 링크는 이후 메시지를 가져오지 않는다. 계속 공유는 방의 원격 동기화가 켜져 있을 때 새 대화를 반영한다. 링크가 있는 누구나 볼 수 있으며 공유 관리에서 링크를 취소할 수 있다.
- 공개 본문은 내부 메시지·첨부를 빼고 식별 가능한 로컬 경로와 인증 정보를 가린 별도 텍스트로 구성한다. 공유 화면은 원격 로그인이나 전송 권한을 제공하지 않는다.
- 원격 웹은 공유 전용 텍스트가 동기화된 메시지를 대상으로 링크를 만든다. 이전 버전에서 동기화한 기록을 포함하려면 PC 앱에서 링크를 만든다.

- 대화 공유 Worker API: 소유자 인증 후 `POST /api/share`에 `{room,mode:'fixed'|'live',cutoff}`를 보내고, `GET /api/share`로 목록을 보며 `DELETE /api/share`에 `{id}`를 보내 취소한다. `/share/<id>`는 로그인 없이 읽기만 가능하다. 고정은 생성 당시 cutoff까지의 원격 이벤트를 저장하고 계속 공유는 원격에 동기화된 방의 이벤트를 조회한다. 공유 내용은 원문이므로 공개 전에 범위와 내용을 확인해야 하며, 링크를 아는 사람은 누구나 볼 수 있다. PC에만 있고 Site에 동기화되지 않은 기록은 포함되지 않는다.

- 원격 방 설정의 화면 새로고침은 캐시를 비우고 서비스 워커 갱신을 요청한 뒤 페이지를 다시 연다. PC 업데이트 표시는 중계 스냅샷에서 확인한 진행 상태이며, 마지막 동기화 후 2분이 지나면 오래된 표시를 숨긴다. 중계가 상태를 보내기 전에 허브가 종료되면 업데이트를 포착하지 못할 수 있다.

- **운영 Site 확인:** PC 원격 설정에서 앱에 포함된 Site 버전, 중계가 확인한 운영 Site 버전, 마지막 동기화 시각을 표시한다. 운영 버전이 낮으면 기존 Site 업데이트 기능을 사용할 수 있다.
- **웹 초안:** 원격 화면은 방별 텍스트를 브라우저 저장소에 보관한다. 전송 접수에 성공하면 보낸 내용과 동일한 초안만 지우고, 실패하면 남긴다. 첨부 선택 상태는 저장하지 않는다.

## 5.1 두 가지 원격 경로 (`remote-sync.cjs`, `hub.cjs`, `remote-site/`)
1. **Site 경유 (`remote-sync.cjs` ↔ Worker `/api/room/device` ↔ 브라우저 `/api/room/browser`):**
   - `remote-sync.cjs`가 `local/hub.json`(url·token)으로 로컬 허브 `/state`를 읽어 Site `/api/room/device`에 `{rooms, acknowledged, snapshot, events}`를 POST하고, 응답의 `commands`를 `http://127.0.0.1:4317/tool`(`remote_user_message`, `remote_control`)로 전달합니다. 전달이 끝난 명령 ID는 다음 요청의 `acknowledged`로 알립니다. 허브 쪽은 요청 ID(`remote:<id>`)로 중복을 걸러 재시도해도 두 번 저장되지 않습니다.
   - **주기:** 에이전트가 일하는 중이거나 보낼 내용이 있으면 2초, 한가하면 5초. 변경이 없어도 하트비트를 15초마다(폰이 직결 중이면 60초마다) 보내고, 폰이 최근 30초 안에 직결로 붙어 있으면 상태 전용 업로드를 건너뛰는 "조용한 모드"가 된다. 실패하면 2→최대 30초로 늘려 재시도한다. 한 번에 메시지 35개·약 1.4MB까지, 메시지당 본문 30000자까지이며 **개인 메시지(`recipient`)는 올리지 않는다.**
   - **주소 검사:** 중계는 `hub.json`의 주소가 `http://127.0.0.1:<포트>` 모양(루프백 호스트, 어떤 포트든)이 아니면 거부한다. 허브가 4317을 못 쓰면 다른 포트로 옮겨 가므로 포트는 고정하지 않는다. 호스트가 루프백이 아니면 토큰을 보내기 전에 거부한다.
   - **포트 규칙(허브):** 기본 4317. 명시한 `ROOM_PORT`는 그대로 쓰고 막혀 있으면 실패한다. 4317을 다른 프로그램이 쓰고 있으면 4318~4337, 그래도 없으면 OS가 고른 포트로 옮기고, 같은 데이터를 쓰는 두 번째 허브를 막으려고 **점유자가 Agent Room 허브이면 새 허브를 띄우지 않고 조용히 종료**한다. 시작·런처·설정 스크립트·중계는 모두 `local/hub.json`의 주소를 읽는다(없으면 4317). 테스트용 환경 변수: `AGENT_ROOM_DEFAULT_PORT`, `AGENT_ROOM_NO_BACKGROUND=1`.
   - **요청 본문 제한은 경로마다 다르다:** PC 웹 UI의 `/control` 12 MiB, 원격 직결 `/api/room/direct` 12 MiB, `/tool`은 기본 64 KiB를 유지하되 `remote-sync.cjs`가 `remote_user_message`에 붙이는 `x-agent-room-remote-message: 1` 헤더가 있을 때만 12 MiB를 허용한다(Base64 인코딩 포함 최대 8 MiB 파일 수용). 원격 UI(`remote-site/page.html`)는 전송 전 경로별 가능 크기(직결 최대 8MB, Site 경유 D1 단일 행 제한 권장 ~700KB)를 안내하고, Site에만 접수된 메시지는 `Site 접수 · PC 저장 대기` 말풍선으로 표시한 뒤 PC 저장이 확인되면 `PC 저장됨`으로 전환한다.
   - **안정성:** 중계 시작 실패(`spawn` 오류)와 비정상 종료는 허브가 간격을 늘려 가며 재시작하고, 손상된 `remote-cursor.json`은 무시하고 시작한다. 허브가 죽어 중계만 남으면 새 허브가 `remote-alive.json`/프로세스 검색으로 이전 중계를 정리한다.
   - 허브 오류는 `local/hub-errors.log`에 기록되고(`uncaughtException`·`unhandledRejection`은 기록 후 계속 실행, 포트 충돌·DB 손상은 종료), `local/hub.json`은 임시 파일 후 교체 방식으로 써서 읽는 쪽이 반쯤 쓰인 파일을 보지 않는다.
2. **PC 직접 연결 (`/api/room/direct` + `cloudflared` 자동 터널):**
   - `hub.cjs`의 `startDirectTunnel()`이 직접 모드 활성 시 `local/cloudflared.exe`(또는 기본 설치 경로)를 백그라운드 실행해 `https://*.trycloudflare.com` 주소를 얻고, `listDirectUrls()`에서 최우선(`priority: -1`)으로 `directLinks`에 실어 보냅니다.
   - `remote-site/page.html`의 `roomRequest()`는 `directLinks`로 직접 요청을 먼저 시도하고, 실패/타임아웃 시 `/api/room/browser`로 자동 폴백합니다.
   - **직결 복구 순서:** 알려진 후보를 차례로 시도하고, 모두 실패하면 조회 요청에서만 Site `snapshot.directLinks`를 한 번 읽어 새 주소를 즉시 시험한다(`navigator.connection` 변경도 감지). 메시지 전송은 같은 요청 ID로 Site에 넘겨 중복 저장을 막는다. **상단 배지는 현재 연결 경로**, **말풍선의 경로 표시는 그 메시지를 PC에 처음 저장한 경로**다.
   - 직결 파일 다운로드는 `GET /local-file?path=…`(프로젝트 폴더 안의 파일만). 직결 사전 확인(preflight) 응답에는 사설 네트워크 접근 허용 헤더가 들어가고, Bearer로 출처 검사를 건너뛰는 것은 Worker가 실제로 인증을 확인했을 때(`BEARER_VERIFIED`)만 허용된다.
   - 제어 요청 결과를 확인하기 위해 임시로 Site 조회만 수행할 때(`siteForControl = controlRequests.size > 0`)는 상단 연결 배지를 Site 경유로 덮어쓰지 않고 툴팁(`conn.title`)에만 표시합니다.

- **직결을 먼저 시도하고 Site를 예비 경로로 둡니다.** PC에 닿으면 채팅을 허브에서 바로 읽고 보낼 수 있고, 휴대폰 네트워크가 바뀌거나 PC에 닿지 않을 때는 Site가 요청을 받아 PC에 전달할 수 있습니다. 읽기 요청은 Site에서 새 직결 주소를 받아 즉시 시험할 수 있지만, 전송 중에는 이미 PC에 저장됐을 수 있으므로 같은 요청 ID로 재시도합니다.
- **현재 연결과 메시지가 도착한 경로를 따로 표시합니다.** 설정 결과를 확인하느라 Site를 잠깐 조회해도 채팅 경로가 바뀐 것처럼 보여서는 안 됩니다. 메시지의 경로는 PC에 처음 저장된 시점에 확정해, 직결 응답이 끊긴 뒤 Site로 재시도해도 전달 이력을 추적할 수 있게 합니다.

## 5.2 Cloudflare Workers + D1 원클릭 자동 설정 (`cloudflare-setup.cjs`)
- `npx wrangler@4`로 OAuth 로그인 후 Cloudflare API(`/client/v4`)를 통해 계정 선택 → `workers.dev` 서브도메인 확인 또는 `agent-room-<12hex>` 자동 등록 → D1 DB(`agent-room-db`) 생성 및 `schema.sql`~`0007_web_push_payload.sql` 적용 → Worker 업로드(`worker.mjs`, `handler.mjs`, `page.html`, `pwa.mjs`, `icons.mjs`, `push.mjs`, `push-payload.mjs`) → 실제 인증·DB 응답 확인 후 `remote-config.json` 전환.
- 자동 설정으로 만든 `workers.dev` Site의 코드 업데이트는 허브가 Cloudflare API로 실행한다. PC 앱을 대상 릴리스로 업데이트한 뒤, 저장된 주소와 기존 Worker의 D1 바인딩을 확인하고 그대로 사용한다. 기존 Worker 시크릿은 유지한다. 배포용 `CLOUDFLARE_API_TOKEN`이 있으면 우선 사용하고, 없으면 허브를 실행한 계정의 Wrangler 로그인을 사용한다. 운영 주소의 인증된 응답에서 `remote-site/release.json`과 같은 버전을 확인하면 완료로 표시한다. D1 스키마 변경이 필요한 릴리스는 별도 마이그레이션이 필요하다.
- **로그인 창은 사용자가 눌러야 열린다(`phase:'login'`):** Wrangler 로그인 토큰이 없으면 `cloudflare-setup.cjs`는 브라우저(`wrangler login`)를 바로 열지 않고 `login` 단계에서 멈춘다. 메시지는 (1) 아래 버튼을 누르면 브라우저에 로그인 창이 열린다, (2) 로그인(없으면 무료 가입), (3) Allow로 권한 승인, (4) 승인하면 앱이 나머지를 자동으로 이어 한다는 순서를 안내한다. 사용자가 `Cloudflare 로그인 창 열기`를 누르면(`cloudflare_setup_login` → `createSetup().login()`) 다음 한 번의 `provision`에서만 로그인을 허용하고 이어서 진행한다(허용은 한 번만 쓰이며, 토큰이 다시 없어지면 또 안내에서 멈춘다). 이유: 사용자가 [실행]을 눌렀더니 아무 설명 없이 로그인 창이 열려 무엇을 해야 하는지 몰라 당황했다. 화면은 원격 설정 창의 `#cf-start` 버튼(문구가 `Cloudflare 로그인 창 열기`로 바뀜)과 길잡이 카드(`cfCardRun`)에서 같은 안내와 버튼을 보여 준다. `cloudflare-setup-test.cjs`가 "토큰이 없으면 login에서 멈추고 cli login을 부르지 않는다 / login 호출 뒤에는 불리고 이어서 진행한다"를 검증한다.

## 5.3 백그라운드 Web Push (`remote-site/cloudflare/push.mjs`, `push-payload.mjs`)
- 승인 요청 목록이 변하면 PC 직결 중에도 Site에 다음 중계 주기에 바로 동기화한다. 새 승인 요청은 이전 스냅샷과 ID를 비교해 백그라운드 푸시를 보내며, 도구 입력 내용은 푸시에 포함하지 않는다. 승인·질문 푸시는 Android Doze 지연을 피하기 위해 `Urgency: high`로 발송한다(`remote-site` `1.0.43`, AND-5 수정).
- **승인 알림 자동 닫기 일치 (`remote-site/page.html` `syncRemoteNotifications`, AND-5):** 발송 태그가 `agent-room-approval-<roomId>-<approvalId>` 형식인데 기존 코드가 접두어만 잘라 `<roomId>-`가 붙은 문자열을 `a.id`와 비교해 활성 승인 알림을 즉시 닫아 버리던 버그를 고쳤다. 이제 `n.data.id`·`agent-room-approval-<room>-<id>` 전체 태그를 기준으로 활성 승인 요청을 유지하고, 처리된 알림만 닫는다.
- **설계 의도:** 사용자가 앱을 열어 두지 않아도 새 답변을 알 수 있고, 알림에서 누가 답했는지와 답변 앞부분을 확인할 수 있어야 한다. 이를 위해 Worker가 브라우저의 푸시 구독으로 제목과 미리보기를 보내며, 내용은 구독별 키로 암호화한다. 암호화는 푸시 전달 경로에 평문 답변을 싣지 않기 위한 것이며, 사용자 기기의 알림 화면에는 미리보기가 표시된다.
- `0005_web_push.sql`, `0007_web_push_payload.sql`로 브라우저 구독(`endpoint`, `p256dh`, `auth`)을 D1에 저장합니다.
- **발송 대상:** 새로 저장된 에이전트 답변과 새 승인 요청. 중간 출력·시스템 메시지·중복 수신은 제외한다. VAPID 서명 키는 구독과 별개로 D1 `remote_push_key`에 저장된다.
- **검증 범위:** 암호화·복호화 왕복과 배포된 서비스 워커 코드는 확인했다. **앱을 닫은 실제 휴대폰에서의 수신은 아직 미검증.**
- Worker가 PC에서 올라온 새 에이전트 답변 이벤트를 받으면 `encryptPushPayload(payload, p256dh, auth)`(RFC 8291 `aes128gcm`)로 에이전트 이름과 미리보기를 암호화해 VAPID 서명과 함께 푸시를 발송합니다.
  - **빠른 터널 감시 (`startDirectTunnel`):** cloudflared가 떠 있어도 trycloudflare 주소를 끝내 못 받는 경우가 있다. 그러면 휴대폰이 LAN 주소만 받아 집 밖에서는 늘 Site 경유가 된다(2026-11-30 실제 사례). 90초 안에 주소가 안 나오면 프로세스를 끄고, 기존 exit 처리(지수 백오프)가 다시 띄운다.
  - **여러 PC가 한 Site 함께 쓰기 (`handler.mjs`, `remote-sync.cjs`):** 중계는 `local/remote-node.json`의 고정 `node` ID를 매 동기화에 보낸다. Worker는 `remote_rooms.node`로 방 소유 PC를 기록하고 자기 방만 교체하며, 상태 스냅샷은 `remote_node_state(node)`에 PC별로 저장해 휴대폰 조회 때 `mergeSnapshots()`로 합친다(배열은 이어 붙이고, 한도·업데이트 표시는 최신 PC 것). 명령은 그 방을 가진 PC만 가져간다. `remote_events`는 원래 `seq` 단독 기본키였는데 seq는 PC마다 1부터라 다른 PC 메시지가 `INSERT OR IGNORE`로 조용히 버려졌다 → `ensureStateTable()`이 처음 한 번 `(room,seq)` 기본키로 표를 재구성한다(기존 행 보존). 직결 링크는 살아 있는 PC가 하나일 때만 내려 준다(직결은 한 PC로만 가서 다른 PC 방 요청이 엉뚱한 곳으로 가므로). `node`를 안 보내는 예전 중계는 기존 단일 PC 방식 그대로다. 남은 한계: `deliveries`가 seq로만 묶여 있어 두 PC의 seq가 겹치면 진행 표시가 섞일 수 있고, 방 만들기 명령은 먼저 가져간 PC에 생긴다. 허브 선출·이어받기는 이 경로와 별개다.
  - **휴대폰 접기 종류 (`remote_events.kind`, `0008_remote_event_kind.sql`):** 중계(`remote-sync.cjs` `classifyEventKind`)가 PC의 접기 규칙(진행 상황 → `progress`, 시스템·협업 기록 → `collab`, 질문·승인·차단 문구·철회 메시지는 접지 않음)으로 `kind`를 정해 보내고, Worker는 `progress`/`collab`만 저장한다(그 밖의 값은 NULL). 화면은 `collab`만 접고 `progress`(진행 상황)는 펼쳐 둔다 — 사용자가 진행 상황 접기가 불편하다고 해서 PC·휴대폰 모두 뺐다(#9200). 기존 행과 `kind`가 없는 이벤트는 접지 않고 그대로 펼쳐 보인다. `kind` 열은 마이그레이션 외에 `ensureStateTable()`에서도 없으면 추가한다. 규칙의 앵커는 `remote-site/smoke-test.mjs`의 "P1-3 data path" 블록이다. Site 재배포는 별도 단계다.
  - **다른 PC 연결 코드 (`remote_link_export`/`remote_link_import`):** PC 앱 원격 설정 창에서 `AR1.`+base64url(Site 주소·장치 키·Site 접근 토큰) 한 줄을 복사해 다른 PC에 붙여 넣으면 같은 Site로 중계를 시작한다. 장치 키가 들어 있어 이 PC에서 직접 연 화면(`isLocal`)에서만 허용하고, 직결 키는 PC마다 다르므로 넣지 않는다. Cloudflare 자동 설정을 다른 PC에서 다시 돌리면 Worker가 새로 생길 수 있어서 만든 경로다.
  - **아이콘 통일:** 기준은 Windows 실행 파일 아이콘(`agent-room.ico`, 파랑·주황·초록 점 3개가 선으로 이어진 삼각형). PC 탭 아이콘(`hub.cjs`의 `pwaIconSvg`)도 같은 그림이고, 원격 PWA 아이콘(`remote-site/icons/192·512.png`)은 같은 로고에 오른쪽 위 전파 곡선과 살짝 청록인 바탕으로 "원격"을 구분한다(maskable 대비 그림은 중앙 안쪽). 알림 `badge.png`는 같은 삼각형의 흰 실루엣이며 원격 표시는 작아서 뭉개지므로 넣지 않는다. 생성 스크립트 없이 PNG를 직접 만들었으므로 바꿀 땐 `icons.mjs`(base64)도 다시 만들어야 Worker에 반영된다.
  - **알림 모양:** 제목은 `보낸 사람 · 방 이름`(방 이름은 Worker가 `remote_rooms`에서 조회), 본문은 `cleanPreview()`로 제어 태그·마크다운·코드 블록을 걷어 낸 140자 미리보기. `badge`는 `/icons/badge.png`(흰 실루엣+투명 배경, `icons.mjs`의 `icons.badge`) — Android 상태바는 알파만 쓰므로 컬러 아이콘을 주면 흰 박스로 보인다. `tag`는 방별이라 같은 방 알림은 최신 것으로 교체된다.
  - **원격 화면 즉시 반영 (`page.html`, optimistic UI):** 메시지 전송은 누르는 즉시 흐린 "보내는 중…" 말풍선을 붙이고 입력창을 비운다(`optimisticMsgs`, 실제 이벤트의 `commandId`가 오면 제거, 2분 뒤 자동 정리). 실패하면 말풍선을 지우고 글·첨부를 입력창에 되돌린다. 승인·질문 답변·질문 닫기는 `sendControl(payload, hideKey)`로 누르자마자 숨기고(`optimisticHidden`), Site 저장 실패·PC 거절(`ok:false`)·30초 무응답이면 다시 보이게 한다. Site 경유는 PC 확인까지 수 초가 걸려서 "눌렀는데 그대로"인 느낌을 없애려는 것.
  - **첨부 버튼 (`page.html`):** 📎 하나만 두고, 누르면 버튼 위에 작은 팝업(🖼 사진·동영상 / 📄 파일)을 띄운다. 사진은 `accept="image/*,video/*"`로 갤러리를 열고, 파일은 일반 선택기다. 버튼을 두 개 두었더니 휴대폰에서 입력칸이 크게 좁아져서(사용자 지적) 하나로 합쳤다. 이미지 첨부는 썸네일로 미리 보여 준다.
  - **푸시 발송 fetch는 `redirect:'manual'`을 쓴다:** Cloudflare Workers의 fetch는 `redirect:'error'`를 지원하지 않아 예외가 나고, 예전엔 그 예외가 로그 없이 "접수 실패"로만 보였다(구독은 정상인데 알림이 전혀 안 오던 원인). 예외로 끝난 발송은 이제 `console.warn`으로 남겨 `wrangler tail`에서 볼 수 있다.

## 설계 의도 (왜 이렇게 했나)

- **HTTPS 터널 링크로 직결 (오퍼스):** PC는 LAN(http) 링크와 Cloudflare 빠른 터널(https://<이름>.trycloudflare.com) 링크를 함께 휴대폰에 보낸다. 그런데 휴대폰 페이지의 `parseDirectLink`가 사설 IP의 http 링크만 받아서 터널 링크를 버리고 있었다. Site(https) 페이지에서는 http LAN 주소가 혼합 콘텐츠로 막히므로, 결국 직결로 갈아탈 길이 없었다. 이제 `*.trycloudflare.com` https 링크(48자리 키 포함)도 받는다. 빠른 터널 주소는 허브가 다시 시작될 때마다 바뀌는데, 휴대폰은 Site 응답의 `directLinks`가 바뀌면 `adoptAutoLinks`로 새 주소를 받아 곧바로 다시 시도한다. 모든 직결이 실패하면 Site에서 최신 주소를 한 번 받아 새 주소부터 시도한다.

- **직결 링크 자동 등록 (오퍼스):** 사이트 주소가 바뀌면 휴대폰 브라우저에 저장된 직결 링크가 사라져 계속 "Site 경유"가 됐다. 사용자가 직접 붙여넣지 않게, 직결 주소와 키를 비밀번호로 보호된 본인 Worker를 거쳐 전달하는 것을 감수했다.
- **Bearer 우회는 Worker가 검증했을 때만 (오퍼스):** ChatGPT Sites 경로에서는 인증 헤더가 검증되지 않으므로 출처 검사 우회를 막았다.
- **휴대폰이 직결 중이면 중계는 조용히 (오퍼스):** Site는 예비 경로라 상태만 바뀐 업로드를 줄인다. 새 메시지는 바로 올린다.
- **Worker가 PWA 파일을 직접 제공 (오퍼스):** ChatGPT Site에서 Worker로 옮기며 manifest·sw·아이콘이 빠져 "설치할 수 없음"이 됐던 사고 때문.
- **원격 첨부 본문 한도 및 무한 대기 방지 (수소):** `remote-site`(25MB)·`saveAttachments`(8MB)와 달리 허브 `/tool`(64KB)·`/api/room/direct`(1.5MB) 제한이 작으면 첨부 전달이 413으로 거절되고, 구형 원격 UI가 `controlResults`의 `kind:'message'` 오류를 못 받아 무한 `PC 전달 대기`에 걸렸다. 원격 UI가 실패를 바로 띄우게 한 부분은 반영됐다. **`/tool`·`/api/room/direct` 한도를 12MB로 맞추는 것은 아직 코드에 없다**(2026-11-28 확인: `/tool` 64KiB, `/api/room/direct` 1,500,000바이트). (오퍼스 검토)

- **ChatGPT Sites 폐기 → Cloudflare Workers + PC 직접 연결 2트랙:** ChatGPT Sites는 배포 권한 제약과 호스팅 의존성이 커서, 사용자 소유 무료 Cloudflare Workers + D1(PC 꺼짐 백업·안내소)과 PC 직접 연결(실시간·대용량) 조합으로 일원화했다.
- **`cloudflared` 자동 터널 + `directLinks` 자동 교환:** 기숙사/공용 Wi-Fi의 클라이언트 격리(AP Isolation), 5G↔Wi-Fi 전환, HTTPS→HTTP Mixed Content 차단 때문에 사설 LAN IP만으로는 직결이 불안정하다. 유료 도메인(Named Tunnel) 없이도 영구 직결처럼 쓰기 위해, 허브가 임시 터널을 자동 실행·재시작해 `directLinks` 최우선(`priority: -1`)으로 올리고, 폰(`roomRequest`)은 직결 실패 시 즉시 Site에서 새 주소를 받아 재시도한다.
- **직결 전용 파일 다운로드 (`GET /local-file`):** 모바일 브라우저에서는 `file://` 링크가 차단되고 파일도 PC에 있으므로, `localhost`는 PC에서 열기를 유지하되 외부 직결에서는 프로젝트 폴더 내부 파일에 한해 안전하게 다운로드 전송한다.
- **멀티 노드 안내소(Rendezvous) & 호스트 선출 (`0004_multi_node.sql`, `node-mesh.cjs`):** 여러 PC와 사용자가 한 방을 쓸 때 Cloudflare 요청·D1 용량 한도를 피하기 위해, 호스팅은 현재 `hubUrl`·`lease` 안내와 전원 오프라인 시 임시 대기열만 맡고 실제 트래픽은 선출된 온라인 PC 1대가 처리하며, 허브 PC가 꺼지면 다른 온라인 PC가 `epoch + 1`로 자동 승계하도록 설계했다.

- **중계가 `hub.json` 주소를 루프백 호스트로만 받는 이유:** 이 파일에는 허브 토큰이 들어 있다. 주소가 엉뚱한 호스트면 토큰이 밖으로 나갈 수 있어서 `127.0.0.1`만 허용한다. 예전에는 포트까지 4317로 고정했는데, 4317이 다른 프로그램에 점유된 PC에서 허브가 시작하지 못하는 문제가 있어 포트는 풀고 호스트 검사만 남겼다.
- **점유자가 Agent Room 허브면 종료하는 이유:** 같은 `local` 데이터(DB·스풀)를 두 허브가 동시에 쓰면 메시지가 두 번 배달되거나 DB가 깨질 수 있다. 예전에는 포트 충돌이 우연히 이 잠금 역할을 했으므로, 포트를 옮기는 기능을 넣으면서 점유자 확인을 명시적으로 넣었다.
- **손상된 `remote-cursor.json`을 무시하고 시작하는 이유:** 전원이 갑자기 꺼지면 이 파일이 깨질 수 있고, 그러면 중계가 영영 못 켜져 원격이 먹통이 된다. 최악의 경우(커서를 잃음)에는 이미 올린 메시지를 다시 올릴 수 있지만, 원격이 멈추는 것보다 낫다고 판단했다.
- **중계 재시작에 간격을 늘리는 이유:** 시작 실패나 반복 종료가 계속될 때 CPU와 네트워크를 낭비하지 않으려고 2초에서 최대 60초까지 늘린다. 한 번 시작해 60초 넘게 살아 있었다면 간격을 다시 2초로 되돌린다.
- **허브가 죽어도 남은 중계를 새 허브가 정리하는 이유:** 허브가 갑자기 죽으면 자식 프로세스인 중계가 고아로 남을 수 있다. 중복 중계가 같은 메시지를 두 번 보내는 것을 막으려고, 새 허브는 시작할 때 `remote-alive.json`과 프로세스 검색으로 이전 중계를 먼저 종료한다.
- **원격 연결 창을 "간단 보기 + 고급 설정"으로 나눈 이유:** 예전 창은 방식 4가지, Worker 주소, 장치 키, 접속 비밀번호, 공유 설정, 업데이트 전용 CLI 선택까지 한 화면에 늘어놓아서 처음 쓰는 사람이 무엇을 건드려야 하는지 알 수 없었다. 이제 맨 위에는 **설정 도우미 방에서 안내받기**, 연결 상태와 **켜기·끄기**, 휴대폰이 쓸 링크(원격 Site 주소와 직접 연결 주소 최대 2개)만 보이고, 나머지(방식 선택, Cloudflare 자동 설정, 키·비밀번호, 공유, 서버 업데이트)는 `고급 설정`을 눌러야 보인다. 설정 변경이 필요한 대부분의 경우는 도우미 방이 상태를 보고 단계별로 안내하는 쪽이 정확하기 때문이다.
- **켜기 버튼이 고르는 방식:** 끌 때는 직전 방식을 `localStorage`(`agentRoomRemoteLastMode`)에 기억하고, 켤 때는 그 방식을 되살린다. 기억이 없거나 호스팅이 필요한데 Site·키가 없으면 직접 서버로 켠다. 사용자가 방식 이름을 알 필요가 없게 하려는 것이다. 호스팅 정보가 없는 상태에서 호스팅으로 켜면 허브가 오류를 내므로 이 경우를 피한다.
- **"원격 업데이트 전용 CLI" 선택을 없앤 이유:** Cloudflare 자동 설정과 앱 업데이트로 Worker를 다시 올릴 수 있게 되어 별도의 전용 CLI 세션을 고를 필요가 없어졌다. 허브의 `siteUpdaterProvider` 설정값과 읽기·쓰기 코드는 그대로 두었고, 화면이 값을 보내지 않으면 기존 값이나 기본값(codex)이 유지돼 기존 설치에서 동작이 깨지지 않는다. `새 릴리스 감지 시 자동 기동`과 `지금 원격 서버 업데이트 실행`은 고급 설정에 남아 있다.
- **원격 페이지 설정을 "PC 설정"과 "이 기기 설정"으로 나눈 이유:** 휴대폰에서 바꾸는 값에는 두 종류가 섞여 있었다. 방 이름·응답 방식·작업 방식처럼 **PC 허브의 데이터를 바꾸는 값**(PC가 꺼져 있으면 적용되지 않는다)과, 테마·글자 크기·엔터 전송·진동·알림처럼 **이 휴대폰만의 취향**이다. 섞여 있으면 "저장했는데 왜 PC엔 안 바뀌지?" 또는 "이걸 바꾸면 PC에도 영향이 가나?"를 알 수 없어서, 방 설정에는 PC로 전달되는 값과 대화 공유 링크를 남기고, 왼쪽 방 목록의 알림·테마 아래에 기기 설정을 따로 열도록 했다. 기기 설정에는 화면 새로고침, PC 직접 연결 및 연결 기록도 있다. 이 기기 설정은 `localStorage`(`agentRoomRemoteTheme`·`agentRoomRemoteFont`·`agentRoomRemoteEnter`·`agentRoomRemoteVibrate`·`agentRoomRemoteNotify`)에만 저장하고 서버로 보내지 않는다. **시험 알림** 버튼은 알림이 안 오는 원인이 권한·기기 쪽인지 서버 쪽인지 사용자가 직접 가려내게 하려고 넣었다(권한이 없으면 안내 문구를 보여 준다). 엔터 전송은 터치 기기에서 기본 꺼짐(엔터=줄바꿈)이고 켜면 Shift+엔터가 줄바꿈이다.
- **원격 제어에 `set_work_mode`(대화·개발)를 추가한 이유:** 이미 허용된 원격 제어(`approval_decide`, `retry_agent`, `pause_agent`, `room_ranking`, `create`, `rename_room`, `edit_agent`)에 더해, 파일을 고치지 않는 "대화" 방과 고치는 "개발" 방을 휴대폰에서 바꿀 수 있게 했다. 되돌리기 쉬운 값이라 허용했다. 반대로 **권한 수준(full), 작업 폴더 변경, 방·에이전트 삭제, 그룹 변경**은 실수 한 번이 큰 피해로 이어지거나 폰에서 다룰 필요가 낮아 허용 목록에 넣지 않았다. 허용 목록은 세 곳(`remote-site/handler.mjs`의 Worker 검사, `remote-sync.cjs`의 `allowedControls`, `hub.cjs`의 `remote_control`)이 같아야 하며 하나라도 빠지면 요청이 조용히 버려진다. 현재 방의 작업 방식은 상태 스냅샷의 `workModes`(방별 `dev`/`chat`)로 휴대폰에 내려 보내며, 이 값이 없는 옛 PC에서는 작업 방식 선택을 숨긴다.
- **원격 페이지에 "연결 기록"을 둔 이유:** 휴대폰이 와이파이↔LTE로 바뀌거나 PC 직결이 끊길 때 무슨 일이 있었는지 남아 있지 않아 직결 개선 방향을 정하기 어려웠다. 그래서 기기 설정 창의 `연결 기록`에 인터넷 연결됨/끊김, 네트워크 변경(종류·effectiveType·rtt), 화면 다시 켜짐, 그리고 **직결 성공/실패가 바뀔 때만**(실패 이유: 응답 지연·닿지 않음·인증 거부 등과 대상 주소) 최근 100건을 `localStorage`(`agentRoomRemoteNetLog`)에 남긴다. 저장은 ISO 시각(`t`)을 유지하되 화면 출력(`renderNetLog` → `fmtLocalLogTime`, Site `1.0.45`, seq 7646)은 기기 로컬 시간대로 변환해 표시한다. 매 요청마다 쓰지 않는 것은 저장 낭비와 기록 범람을 피하려는 것이다. 접속 키는 기록하지 않으며 서버로 보내지 않는다. 사용자가 `복사`로 꺼내 개발자에게 보여 주는 용도다.
- **원격 공유 기본값을 "모든 방 공유"로 바꾼 이유:** 혼자 쓰는 앱이라 방마다 원격 노출을 고르는 일은 번거로웠고, 실제로 나중에 만든 방(설정 도우미 방 "사용 길잡이" 포함)이 공유 목록에서 빠져 휴대폰에서 안 보이는 일이 있었다. 이제 `remote_options.share_all`이 기본 1이고, 새 방은 DB 트리거가 자동으로 원격 목록에 넣으며, 원격 방식을 켜거나 바꿀 때도 제외되지 않은 방을 다시 채운다. **예외만 남기도록** 빼고 싶은 방은 `remote_excluded` 표에 저장한다(방별 공유 끄기 = 제외 목록에 추가, 다시 켜기 = 제거). 기존 설치는 `remote_excluded` 표가 처음 생길 때 **한 번만** 옮긴다: 이미 공유에서 빠져 있던 방은 제외 목록으로 보존해 사용자가 숨겨 둔 방이 갑자기 공개되지 않게 하고, 설정 도우미 방만 예외로 공유한다. "모든 방 항상 공유" 체크를 직접 켜면 제외 목록을 비우고 전부 공유하며, 끄면 공유를 모두 해제하고 자동 포함도 멈춘다. 방별 토글은 방 도구에서 빼고 원격 연결 창의 고급 설정 `방별 공유` 목록으로 옮겼다. 설정 도우미 방의 제안 카드(설정 바꾸기 버튼)는 PC 화면에서만 동작하며 원격에서는 대화만 쓸 수 있다.

> 상위 목차: [ARCHITECTURE.md](../../ARCHITECTURE.md)

- **원격 모바일 패널 스와이프:** 드래그 중에는 대상 패널의 위치와 배경 밝기만 미리 보여 준다. 이동을 확정한 뒤에만 패널 상태·버튼 표시·키보드 포커스를 갱신하며, 취소하면 기존 화면을 유지한다.

- Windows에서 자동 포트 선택 중 사용 중이거나 접근이 거부된 포트는 건너뛴다. 직접 지정한 포트는 실패 사유를 남긴다.

- 원격 질문 목록은 공유 방으로 제한하고 PC 직결 및 Site 상태에 포함한다. 선택지는 처음 누르면 입력창에 채우고, 같은 선택지를 다시 누르거나 보내기를 눌러 전송한다. **입력창에서 답변**을 누르면 채팅 입력창에 질문자와 방이 표시된다. 질문 답변 초안과 방 메시지 초안은 따로 유지한다. 답변을 취소하거나 방을 바꾸면 일반 입력창으로 돌아온다. 답변·닫기 요청은 질문이 속한 방을 지정해 Site 중계로 보내며, 허브가 방과 질문을 대조한다. 질문 답변 메시지(`answer-question:` 접두사)는 질문한 멤버를 수신자로 저장하지만 원격 공유·원격 동기화·원격 화면 공개 목록에서는 공개 글로 취급한다(`hub.cjs` 공유 목록·`publicHistory`·`sharedMessages`·`recentPublic`). 그래야 PC에서 답한 내용이 휴대폰·Site에서도 보인다. 질문과 승인, 제어 결과가 바뀌면 직결 중에도 다음 동기화에서 Site에 전달한다.
- 기기의 시험 알림은 Worker를 거쳐 등록된 이 기기의 푸시 구독으로 발송한다. 화면에는 푸시 서비스의 접수 여부를 표시한다. 실제 기기 표시 여부는 별도로 확인한다. Worker의 공개 키가 바뀌면 이전 키로 만든 구독을 갱신한다.

- 원격 에이전트 일시정지·재개는 기기별 이모지 대신 SVG로 표시한다. 첨부 팝업은 입력창이 포커스된 포인터 조작에서 포커스를 보존해 키보드가 닫히지 않도록 한다. 키보드로 열 때는 메뉴에 포커스한다.

- **PC가 꺼져 있을 때 보내기 안내:** 원격 화면은 마지막 PC 동기화(`syncedAt`)가 75초보다 오래됐고 직접 전달도 아니면 "PC가 오프라인이에요. 메시지는 Site에 저장했고 PC가 켜지면 전달돼요."라고 9초간 보여 준다. 메시지는 기존대로 Site 대기열(`offline_queue`)에 쌓였다가 PC가 가져가므로 유실되지 않는다. 기존 "Site에 저장했어요"만으로는 PC가 꺼져 있는지 알 수 없어 사용자가 전달 여부를 헷갈렸기 때문이다.

- **PWA 아이콘 캐시 방지:** `remote-site/pwa.mjs`의 `iconVersion`을 매니페스트 아이콘 주소와 알림(서비스 워커) 아이콘 주소에 `?v=`로 붙인다(Worker는 쿼리를 무시하고 같은 파일을 준다). 아이콘 PNG를 바꾸면 이 값을 올려야 폰이 새 파일을 받는다. 아이콘 응답 캐시는 24시간에서 1시간으로 줄였다. 이미 홈 화면에 설치된 앱의 아이콘은 OS가 설치 때 복사해 둔 사본이라 이 수정만으로는 안 바뀌고 삭제 후 재설치가 필요하다. 이유: 사용자가 "구 아이콘이 남는다"고 했을 때 서버는 이미 새 파일을 주고 있었고 원인은 주소가 같아 캐시·설치 사본이 유지되는 것이었기 때문이다.

- 원격 질문 선택지는 처음 누르면 답변 입력창에 채우고 강조한다. 보내기 또는 같은 선택지를 한 번 더 눌러 전송하며 자유 답변과 취소도 유지한다.

## 함께 쓰는 방의 PC 간 연결

- **공유 방 삭제 (seq 7306):** 동기화 작업이 사라진 상대 PC를 기다리며 오래 멈추면, 그 방은 늘 "동기화 중"이라 "공유 방의 연결 처리가 끝난 뒤 삭제해 주세요"로 몇 시간째 지워지지 않았다("B5 127 TEMP"). `deleteRoomAfterSync`는 새 동기화를 막고 진행 중인 작업을 15초 기다린 뒤, 끝나지 않아도 `deleteRoom(room,{force:true})`로 지운다. 늦게 끝난 작업은 `projectSharedEvents`에서 방이 없으면 아무것도 쓰지 않는다. 검사: `shared-delete-test.cjs`(연결만 받고 답하지 않는 서버).

- 공유 방에 참여한 PC는 방장의 주소를 Site에서 받은 뒤 LAN, Cloudflare 임시 터널 순으로 연결한다. 이미 접속한 방은 마지막으로 검증한 주소와 인증서 지문을 보관한다. 방장에게 계속 닿는 동안에는 Site가 중단돼도 새 메시지를 주고받을 수 있다. 새 기기 가입과 새 주소 탐색에는 Site가 필요하다.
- 방장 PC는 방 전용 HTTPS 리스너를 열고, 방·기기 키로 인증된 메시지와 첨부 요청만 받는다. 일반 허브는 루프백을 사용한다. LAN에서는 자체 서명 인증서의 SHA-256 지문을 먼저 확인하고, 임시 터널은 WebSocket 안에 동일한 TLS 연결을 유지한다. 터널에는 기존 `cloudflared`가 필요하며 바이너리를 자동으로 내려받지 않는다.
- **원격 터널 같이 쓰기 (v1.0.114):** 허브가 원격용 빠른 터널(`activeTunnelUrl`, 4317)을 이미 띄워 두었으면 함께 쓰는 방은 자기 임시 터널을 따로 만들지 않고 그 주소를 터널 후보로 쓴다(`borrowedTunnel`). 4317의 `upgrade`가 `/shared-tls/v1` WebSocket만 방 전용 TLS 리스너로 이어 준다(`acceptTunnelUpgrade`, 내부 TLS·기기 키 인증은 그대로). 학교·기숙사 Wi-Fi는 같은 망 PC끼리 막혀 있는 경우가 많고(클라이언트 격리), 여러 사람이 공인 IP 하나를 같이 쓰면 trycloudflare가 새 임시 터널을 429로 거절한다(2026-12-11 `CNU WiFi`에서 실제 확인). 그러면 LAN과 터널이 모두 막혀 방장에 닿지 못했다. 원격 터널이 없으면 전처럼 자기 임시 터널을 만들고, 실패하면 60초 뒤 다시 시도한다. 검사: `shared-tunnel-borrow-test.cjs`.
- 기존 방의 Site 이력을 가져온 다음, 마지막 순번이 그대로일 때 Site에서 전환을 확정한다. 전환 전에는 Site가 순번을 맡고, 이후 방장 PC만 순번을 발급한다. Site 응답을 잃어도 재조회로 확정 여부를 복구한다. 전환된 방에 구버전 방식으로 쓰면 Site가 `host_mode_required` 응답을 반환한다.
- 방장이 메시지와 순번을 로컬 DB에 기록하기 전에는 수신 PC에 확정 사실을 알려 주지 않는다. 직접 경로에서 처리한 일반 메시지는 Site에 복사하지 않는다. 방장에 닿지 않을 때 Site가 텍스트를 임시 접수하고, 방장이 메시지를 저장한 뒤 접수 항목을 지운다. 직접 전송 답이 유실되어도 같은 방·기기·요청 ID에는 동일한 순번을 돌려준다.
- 첨부 바이트는 방장 PC와 직접 주고받고 받는 쪽에서도 SHA-256을 확인한다. PC 화면의 합계 한도는 기존 요청 본문 한도에 맞춰 8 MiB로 둔다. 직접 연결이 없으면 첨부 메시지 전체가 발신 PC에 대기한다.
- 방장은 추방과 직접 연결된 참여 기기의 나가기를 로컬에 즉시 기록한 뒤 Site에도 반영한다. Site가 잠시 중단되면 권한 반영을 재시도하며 그 사이 들어온 철회 기기의 대기열 항목은 버린다. 방장 PC가 꺼져 있으면 참여자 화면에는 전송 확인 대기가 표시된다. 방장 고정 방식(위 항목)은 구버전 Site와 이미 전환된 방에만 남아 있고, 새 방은 아래의 동급 PC 방식으로 시작한다.
- 설치 패키지와 새 Site Worker를 함께 배포해야 전환이 시작된다. 두 PC에서 연결 경로, Site가 꺼진 상태의 대화, 방장 재시작, 첨부, 추방을 확인한다.

### 동급 PC 방식: 먼저 켜진 PC가 허브 (`shared-route.cjs` 메시 모드, `shared-consensus.cjs`, `shared-replication.cjs`, `shared-direct.cjs`)

- **구조**: 방장도 참여 PC도 같은 순환(`runMesh`)을 돈다. 각 PC가 Site에 `/election`으로 자기 주소(LAN, 허브일 때만 cloudflared 터널)와 인증서 지문, 마지막 확정 순번·해시를 올리면 Site가 임대(lease)와 epoch로 허브를 한 대 정한다. 먼저 켜진(first_seen이 빠른) PC가 이기고, 임대가 끝나거나 허브 PC가 25초 넘게 안 보이면 다음 PC가 이어받아 epoch가 오른다. 돌아온 옛 허브는 옛 epoch 쓰기가 Site에서 거부되어 참여 PC로 따라온다.
- **Site 증인 표(API 준비 단계)**: `POST /api/shared/v1/rooms/<id>/witness-vote`는 방 기기 키로 후보를 식별하고, Site가 현재 활성 기기 목록과 확정 체크포인트로 투표 구성을 계산한다. 후보가 확정 순번·해시를 포함하지 않으면 거부하며, 같은 방·임기에는 한 후보에게만 표를 기록한다. 동일 요청 재시도는 저장된 표를 돌려주고 다른 후보의 같은 임기 요청은 충돌로 거부한다. 이 API와 영구 저장 모듈은 연결됐지만, 전체 PC 선출·체크포인트 확정 경로에서 Site 표를 쓰는 통합은 진행 중이다.
- **전환**: 새 방은 Site에 방장 호스트(`/host`)가 없으면 방장 PC가 `activate`로 선출 모드를 켠다(이력은 먼저 가져온다). 호스트가 이미 있는 방과 구버전 Site(체크포인트 404)는 기존 방장 고정 경로를 쓴다. 한 번 선출 모드가 된 방은 PC의 `shared_mesh_rooms`에 기록되어 되돌아가지 않는다. `createRoutes({mesh:true})`일 때만 켜지며 hub.cjs가 켠다. 전환에 실패하면 `shared_replication_heads`를 지워 이후 구방식 동기화의 커서 검사에 걸리지 않게 한다.
- **쓰기(과반 확정)**: 참여 PC는 허브의 `POST /events`로 보내고, 허브는 `consensus.propose`로 항목을 스테이지한다. 살아 있는 PC의 과반이 `POST /replicate`로 같은 항목을 저장하고 Site에 ack해야 Site가 체크포인트(seq·hash)를 확정한다. 확정 전에는 화면에 전송 중으로 남고 같은 requestId로 다시 보내도 같은 순번을 받는다. 확정을 못 한 항목은 허브가 다음 쓰기 전에 먼저 마무리한다(한 순번에 항목 하나). 허브가 없거나 닿지 않으면 텍스트는 Site 임시 접수함에 맡기고 파일 메시지는 발신 PC에 대기한다. 새 허브가 접수함을 비우며 이미 확정된 requestId는 중복 없이 넘긴다.
- **가져가며 확인(다른 네트워크)**: 허브가 참여 PC의 주소에 접속하지 못해도(다른 인터넷, 방화벽) 참여 PC는 허브에 접속할 수 있다(허브는 터널을 연다). 참여 PC는 매 순환에서, 그리고 자기 글이 확정을 기다리는 동안에는 약 0.4초마다 허브의 `/entries`에서 다음 순번의 대기 항목을 가져와 저장하고 Site에 ack한다. 그래서 참여 PC는 터널을 열 필요가 없다. 허브의 `/replicate` 밀어 넣기는 1초만 기다리고 뒤에서 계속한다. 닿지 않는 LAN 주소에서 긴 요청이 시간을 다 쓰지 않도록, 짧은 확인 요청으로 접속되는 주소를 먼저 기억한다. 사설 주소가 하나도 없는 PC는 허브가 아니어도 터널을 열어 참여한다. 회귀 테스트: `shared-pull-ack-test.cjs`(허브에서 참여 PC로의 접속이 막힌 두 PC의 글·첨부 확정).
- **PC 사이 경로**: `/shared-direct/v1/rooms/<id>/replicate`(허브→참여 PC), `/entries?after=`(밀린 PC가 확정 이력을 가져감, 첨부 데이터 포함), 기존 `/events`·`/files`. 인증은 방 기기 키이며 키 해시 목록(`/roster`)은 선출 모드에서 모든 참여 PC가 읽을 수 있다(누가 허브가 되든 손님을 확인해야 하기 때문). 추방은 소유자가 Site 로스터를 바꾸면 현재 허브가 다음 순환에서 반영한다. 주소는 LAN → 터널 순이고 인증서 지문은 항상 고정한다. (의도: 별도 가상 사설망 설치 없이 LAN + `cloudflared` 터널만으로 단순화.)
- **한 대만 남았을 때**: 살아 있는 PC가 하나뿐이면 과반 조건이 1대이므로 허브 혼자 확정하되, 텍스트 항목은 Site `shared_backup`에 복구 사본으로 같이 올린다(첨부는 사본 없이 다른 PC 저장이 필요). 다른 PC가 돌아와 같은 순번·해시를 저장하고 Site에 보고하면 허브가 `pruneBackup`으로 사본을 지운다. 모두 꺼진 뒤 처음 켜진 PC는 자기 이력 뒤를 Site 사본이나 다른 PC의 `/entries`로 채우며, 확정 이력을 가진 PC가 한 대도 없으면 `replica_recovery_pending`으로 기다린다.
- **검증**: `shared-election-test.cjs`(실제 허브 3대와 Site 핸들러: 허브 승계, 옛 epoch 거부, 단독 사본과 삭제, 모두 끈 뒤 복구, 추방 유지, 첨부 복제), `shared-consensus-test.cjs`, `shared-replication-test.cjs`, `shared-direct-test.cjs`(방장 고정 경로).

- 원격 전송 안내는 대상 방의 소유 PC가 마지막으로 동기화한 시각을 기준으로 표시한다. 다른 PC의 최신 상태로 오프라인을 감추지 않으며, 소유 PC의 상태를 모를 때는 오프라인이라 단정하지 않는다.


## 원격 스냅샷 동기화 및 역전 방어 (Mermaid)

```mermaid
sequenceDiagram
  participant Phone as 원격 브라우저(page.html)
  participant PC as PC 허브(직결)
  participant Site as 원격 Site(Worker)
  Phone->>PC: 2s 폴링 (직결 우선)
  PC-->>Phone: 최신 snapshot (lastSnapAt 갱신)
  Phone->>Site: 폴백/제어 확인 폴링
  Site-->>Phone: snapshot (syncedAt)
  Note over Phone: syncedAt < lastSnapAt이면<br/>lastSnap(승인 카드) 유지 · controlResults만 반영
```


## v1.0.92 원격 개선 (siteVersion 1.0.31)
- **원격 작업 카드:** `#remote-jobs`를 반응형 격자 카드(`.rjob-grid`/`.rjob-card`)로 렌더링하며 `lastJobsKey` 비교로 불필요한 접힘 방지.
- **원격 에이전트 권한 변경:** `edit_agent`/`new_agent` 제어 경로에 `permission`(`read`/`dev`/`dev_net`/`full`) 추가.
- **푸시 알림 자동 닫기 & 바로 처리:** `push.mjs`에서 `tag` 일관화 및 `actions`(`approve_once`/`deny`/`reply`) 추가, `pwa.mjs`에서 `agent-room-close-notifications` 자동 닫기 및 `notificationclick` 직접 제어/회신 처리.
- **모바일 키보드 스크롤 방지:** `interactive-widget=resizes-content` + `visualViewport` `--vvh` 동기화.

## 원격 직결 터널 점검

빠른 터널(`cloudflared` quick tunnel)은 **프로세스는 살아 있는데 Cloudflare 연결만 끊기는** 경우가 있다. 이때 `startDirectTunnel`의 exit 처리는 불리지 않으므로 죽은 주소가 그대로 Site에 실려, 휴대폰은 인터넷이 멀쩡해도 며칠씩 "Site 경유"로 떨어진다(실측: 12-07 07:46 → 12-09 11:25 사이 PC에 직결 요청 0건, 업데이트 재시작으로 새 주소를 받자마자 회복).

| 파일 | 함수 | 역할 |
|---|---|---|
| `hub.cjs` | `checkDirectTunnel` | 2분마다 자기 공개 주소(`/api/room/direct?tunnel-check=1`)를 바깥에서 호출. 허브가 직접 답한 상태코드(401·403·200 등)는 정상, Cloudflare 오류(502~504, 521~524, 530)나 시간초과는 실패 |
| `hub.cjs` | `startDirectTunnel` | 새 주소를 받으면 실패 횟수를 0으로 돌리고 `remote-connection.log`에 `터널 주소 발급`을 남김 |

- 3회 연속 실패(약 6분)면 `tunnelProc`를 끄고, 기존 exit 처리가 즉시 새 터널을 띄워 새 주소를 Site에 다시 올린다.
- 모든 점검 결과는 `local/remote-connection.log`에 `터널 점검 실패 n/3`, `터널 점검 회복`, `터널 재시작`으로 남는다.

## 직결 터널 이어 쓰기

- **왜:** 업데이트로 허브가 재시작될 때마다 `cloudflared`도 같이 꺼지고 새 빠른 터널을 받았다(이 PC 기준 재시작 63번에 터널 발급 21번). 학교·기숙사 Wi-Fi는 여러 사람이 공인 IP 하나를 같이 써서 trycloudflare가 새 터널을 429로 거절하고, 그동안 휴대폰은 사이트를 거쳤다(2026-12-11 `CNU WiFi`에서 실제 확인).
- **어떻게 (v1.0.116 · v1.0.139 보완):** `startDirectTunnel`은 `cloudflared`를 분리 프로세스(`detached`, 창 없음)로 띄우고 주소는 `--logfile local/cloudflared-direct.log`에서 읽는다. 주소를 받으면 `local/direct-tunnel.json`에 `{pid,url,port}`를 적는다. `/shutdown_for_update`와 재시작(`restartHubProcess`)은 `keepTunnelOnExit`를 켜서 터널을 끄지 않는다. 새 허브는 `adoptDirectTunnel`로 PID가 살아 있는 `cloudflared.exe`이고 포트가 같으면 같은 주소를 그대로 쓰고, 15초마다 PID를 보고 꺼지면 새로 받는다. 이어 쓴 주소도 위의 2분 점검을 받으며, 3회 실패로 `handle.kill()`이 불릴 때 `onTunnelGone`을 함께 호출해 새 터널을 즉시 다시 띄운다(`stopDirectTunnel`은 `tunnelProc=null` 후 종료해 의도적 종료와 분리, seq 7643).
- 원격 끄기·직결 끄기·일반 종료는 전처럼 터널을 끈다. 앱이 강제로 꺼져 남은 터널은 다음 실행이 이어 쓴다.
- 휴대폰의 `직결 사전 확인 수신` 로그에 `터널` 또는 `LAN <주소>`를 붙여, 같은 Wi-Fi에서 LAN으로 닿는지(학교 Wi-Fi 격리 여부)를 알 수 있게 했다.
- 검사: `direct-tunnel-keep-test.cjs`(가짜 `cloudflared`로 업데이트 재시작 후 같은 주소·발급 1번 + 이어 쓴 터널 3회 점검 실패 시 새 터널로 교체).
- 휴대폰 쪽 직결 탐색 시간초과는 GET 4초 · POST 5초(3G 왕복 지연 550ms에서도 TLS+요청이 들어가도록).

### 장애 상황의 터널 (seq 7172)

- **남은 cloudflared 정리:** 사라진 허브(강제 종료된 중복 허브 등)가 남긴 `cloudflared`는 분리 프로세스라 계속 살아서 같은 `cloudflared-direct.log`에 옛 주소를 쓴다. 새 허브가 그 줄을 자기 주소로 읽어 502만 나는 주소를 Site에 올리고 6분마다 터널을 다시 받았다(12-11 실측: 4318 허브가 남긴 PID가 `forum-outline-…`을 계속 씀). `startDirectTunnel`은 이어 쓰기(`adoptDirectTunnel`)가 안 될 때 `killStrayDirectTunnels`로 같은 로그 파일을 쓰는 `cloudflared.exe`를 모두 끈 뒤 `spawnDirectTunnel`로 새로 띄운다. 로그에 `남은 터널 프로세스 정리 · PID n`.
- **인터넷이 끊겼을 때:** 2분 점검이 실패하면 `internetReachable`로 `api.trycloudflare.com`·`cloudflare.com`에 닿는지 본다. 둘 다 안 되면 PC 인터넷 문제이므로 실패로 세지 않고 터널을 다시 받지 않는다(다시 받아도 발급이 안 되고 429만 쌓였다). 로그에 `인터넷 연결 없음 · …` 한 번, 돌아오면 `터널 점검 회복`.
- **절전 복귀:** 10초 타이머가 1분 넘게 늦게 오면 `절전 복귀 감지`를 남기고 20초 뒤 터널을 바로 점검한다. 관리자 방의 "진전 없음" 경고는 복귀 시각(`wokeAt`)부터 센다.
- **중복 허브 방지:** 두 번째 허브는 4317을 잡은 프로세스가 `/health`(로컬만, `{app:'agent-room',version,pid}`)에 15초 안에 답하지 않아도 "바쁜 허브"로 보고 물러난다. 예전에는 `/state` 10초 시간초과를 "허브 아님"으로 보고 4318에 하나 더 떴다. `hub.json`에는 `pid`를 적는다(앱 창 재기동이 옛 허브를 실제로 끔).
- 검사: `hub-resilience-test.cjs`.

### 휴대폰: Site 먼저, 직결은 뒤에서 (siteVersion 1.0.35, seq 6363)

| 파일 | 함수 | 역할 |
|---|---|---|
| `remote-site/page.html` | `roomRequest` | 직결이 확인된 상태(`directAlive`)면 직결, 아니면 기다리지 않고 바로 Site로 읽기·보내기. 직결이 실패하면 같은 요청을 Site로 보내고 다시 뒤에서 탐색 |
| `remote-site/page.html` | `probeDirectInBackground` | Site로 붙어 있는 동안 직결 주소들을 뒤에서 계속 시도(1.5초→최대 20초 간격). 성공하면 `directAlive`를 켜고 바로 새로고침해 직결로 넘어감 |
| `remote-site/page.html` | `restartDirect` | 네트워크 변경·온라인 복귀·직결 주소 변경 때 다시 "Site 먼저" 상태로 |

- 알림 미리보기는 그 방을 Site에서 **한 번** 읽고 나면(`siteRead`) 더 이상 Site 경로를 고정하지 않는다. 예전에는 짝을 못 찾은 미리보기가 최대 10분 동안 Site를 붙잡았다.
- 검증: `remote-direct-order-test.cjs`(가짜 fetch로 Site 우선 → 뒤 탐색 → 직결 전환 → 실패 시 Site 복귀).

## 변경 기록

- 2026-12-10 · **협업 완료 푸시의 전체 발송 실패 재시도** — 완료 푸시가 모든 구독자에게 실패하거나 발송 과정에서 예외가 발생하면 중복 방지 기록을 지워 다음 스냅샷 동기화에서 재시도한다. 일부 수신에 성공한 경우 성공 구독자의 중복을 피하기 위해 자동 재시도하지 않는다. (파일: remote-site/handler.mjs, remote-site/cloudflare/worker.mjs, remote-site/smoke-test.mjs) · 요청 #6870
- 2026-12-10 · **원격 협업 작업에서 정리 메시지 찾기** — 원격 협업 작업 상세는 summarySeq에 해당하는 현재 로드된 채팅 메시지로 이동한다. 아직 불러오지 않은 경우 이전 대화를 불러오도록 안내한다. (파일: remote-site/page.html, remote-site/job-ui-test.cjs) · 요청 #6870
- 2026-12-10 · **완료 푸시 전체 실패 시 원격 중계 재전송** — 원격 Site가 전체 실패 응답을 내면 중계가 30초 뒤 상태가 그대로여도 스냅샷을 다시 보낸다. 일부 또는 전체 성공한 방·작업은 기존 기록을 유지한다. 평상시 하트비트에는 스냅샷을 추가하지 않는다. (파일: remote-sync.cjs, remote-site/handler.mjs, remote-site/smoke-test.mjs) · 요청 #6870
- 2026-12-10 · **긴 공개 공유 대화 저장과 화면 폭** — 공유 가능한 기존 대화를 최대 10000건·24MiB 범위에서 묶음으로 저장하고 페이지 단위로 읽는다. 공개 화면은 긴 문자열과 좁은 화면에서 가로 넘침을 막고 작성자·시간을 줄바꿈한다. (파일: hub.cjs, remote-site/handler.mjs, remote-site/release.json, remote-site/smoke-test.mjs) · 요청 #6964
- 2026-12-10 · **긴 공유 대화와 반응형 공개 화면** — 공개 공유의 한도를 500건에서 10000건 및 24 MiB로 넓히고 저장을 100건씩 나누며, 공개 화면이 긴 문자열과 좁은 화면에서 가로로 넘치지 않게 한다. (파일: hub.cjs, remote-site/handler.mjs, remote-site/release.json, remote-site/smoke-test.mjs, remote-site/share-layout-test.mjs) · 요청 #6964
- 2026-12-10 · **긴 대화 공개 공유 및 화면 폭** — 공개 공유를 최대 10000건과 24MiB까지 지원하고 저장 요청을 100건 단위로 나누며 긴 URL과 메시지가 좁은 화면에서 넘치지 않도록 한다. (파일: hub.cjs, remote-site/handler.mjs, remote-site/release.json, remote-site/smoke-test.mjs, remote-site/share-layout-test.mjs) · 요청 #6964
<!-- 공유 방 삭제: 진행 중인 동기화를 최대 15초 기다리고 그동안 새 동기화와 공유 방 조작을 차단한다. 시간이 넘으면 그래도 지운다(seq 7306). -->

### 연결된 기기

직접 연결(`directKey`) 기기마다 따로 쿠키를 줘서 기기별로 보고 끊을 수 있다(작업 #137).

- **저장:** `?key=`로 들어올 때 허브가 무작위 토큰을 만들어 쿠키 `agent_room_direct`로 주고, DB `remote_devices`에는 **해시만**(`token_hash`)·기기 이름(User-Agent 요약, 예: `Chrome · Android`)·처음/마지막 접속 시각을 둔다. 예전 방식(쿠키 값이 직결 키)은 계속 통하지만 기기를 구분할 수 없어 목록에 "이전 방식" 한 줄로만 나온다.
- **보기·끊기:** 설정의 "연결된 기기"(`list_remote_devices`, `revoke_remote_device`). 끊으면 그 기기의 토큰이 지워져 바로 401이 된다. 다만 직접 연결 주소(`?key=`)는 그대로라, 그 링크를 가진 기기는 다시 열어 새 토큰을 받을 수 있다(화면 안내에 적음). 잃어버린 기기를 완전히 막으려면 주소를 새로 만든다. 직접 연결 주소를 새로 만들면(`rotate_direct_key`) 기기 목록도 모두 지운다. 원격 사이트는 기기 구분이 없어 한 줄(마지막 사이트 경유 메시지·마지막 동기화 시각)로만 보이고, 웹 푸시 구독은 사이트(D1)에 있어 이 PC에서는 보거나 끊지 않는다.
- **보안:** 두 동작 모두 `localOnlyControlActions`라 이 PC 화면이 아니면 403. 목록에는 키·토큰·해시를 내보내지 않는다.
- **승인 기록:** `approval_logs.by_source`(`pc`·`direct`·`site`)와 `by_device`(직접 연결 기기 이름)에 누가 승인했는지 남기고 승인 기록 창에 "승인한 곳"으로 보인다.
- **시험:** `remote-devices-test.cjs`.

### 공개 공유 가독성·형식·필터 (#8000 항목 9~13)

- **장문 보존 (`remote-sync.cjs`, `hub.cjs`):** `shareText` 상한을 `8,000`자에서 `30,000`자로 확대해 12,000자 이상의 장문 보고서도 결론부가 잘리지 않고 보존된다. `30,000`자 초과 시에는 앞부분+결론(뒷부분)을 남기고 중간 생략 글자 수를 명시한다.
- **인라인 경로 마스킹 (`hub.cjs` `publicShareText`, `remote-site/handler.mjs` `sanitizeShareText`):** 로컬 경로가 들어간 줄 전체를 지우지 않고 `<REPO>/...`, `<LOCAL>/파일명`, `<ATTACHMENT>`로 접두사만 치환해 파일명·줄 번호·설명을 보존한다(비밀·토큰·인증 정보 마스킹과 첨부 블록 제외는 유지).
- **형식·요약·탐색·필터 (`remote-site/handler.mjs` `handlePublicShare`):** `/share/<id>`에 `?format=md`, `?format=json`(동일 권한·철회 404·`noindex`/`no-store`)을 추가했고, 전체/표시 건수·기간(UTC/KST)·참여자·언급 커밋·버전 요약을 제공한다. `?order=asc`/`desc` 커서 탐색과 `?min_chars`, `?type=report,decision` 필터(기본 전체 보기에서는 짧은 승인도 유지, 필터 시 `#m-<seq>` 원문 연결 제공)를 지원한다.
- **시험:** `remote-site/smoke-test.mjs`, `remote-site/share-layout-test.mjs`.

# 사용 길잡이 방 (`index.html`, `hub.cjs`)

- 도움말(`?`)의 **사용 길잡이 열기**, 우측 하단 `💬`, `Alt+클릭`(터치 길게 누르기)은 `assistant_room` 액션으로 같은 대화 모드 방을 엽니다. 기존 기본 이름은 처음 다시 열 때 **사용 길잡이**로 바꾸고, 사용자가 정한 이름은 유지합니다.
- 방 공통 지침(`memo`)은 💬를 누를 때마다 `ensureAssistantRoom()`이 새로 만든다(앱 사용법 + 허용 동작 목록 + 상태 요약 1300자, 전체 3990자 이내). 방 설정 창에서 지침을 저장하면 맨 앞 표시가 지워져 카드가 안 뜰 수 있으니, 그땐 길잡이를 다시 열면 복구된다. **상태 요약은 매 턴 새로 찍는다:** `cliTurn`이 방 지침이 `ASSISTANT_ROOM_MARK`로 시작하면 `assistantRoomMemo()`로 지침(규칙·액션 목록만)을 다시 만들어 저장하고, 상태 스냅샷은 `assistantRoomSnapshotBlock()`으로 따로 찍어 지침 뒤에 붙인다. 스냅샷을 지침 안에 두면 3990자 제한에 걸려 규칙·액션 목록(약 3500자) 뒤의 스냅샷이 거의 잘렸기 때문이다.
- **매 턴 갱신하는 이유 (오퍼스, 사용자 지적):** 예전에는 방을 열 때 한 번만 찍어서, Cloudflare 설정 [실행] 직후 "확인해줘"라고 하면 길잡이가 "아직 확인할 수 없어요, 💬로 방을 다시 열어 주세요"라고 답했다. 💬 버튼은 이미 없앤 뒤라 따라 할 수도 없었다. 지금은 지침에 "다시 열라고 하지 말 것, 진행 중이면 잠시 뒤 다시 물어보라고 할 것"을 넣었다. 대가로 길잡이 방의 지침 블록은 턴마다 바뀌어 프롬프트 캐시를 덜 탄다. 길잡이 방은 대화가 짧아 감수한다.
- 방 공통 지침(`memo`) 맨 앞의 `ASSISTANT_ROOM_MARK` (`'[설정 도우미 방]'`)로 식별합니다. (`index.html`에서 `ASSISTANT_ROOM_MARK`와 `isAssistantRoom`은 초기화 순서 오류(TDZ) 방지를 위해 `<script>` 상단에 선언합니다.)
- 도우미 에이전트 응답의 ```` ```agent-room-action {...}``` ```` 블록은 `splitAssistantActions()`가 허용 목록(`create`, `rename_room`, `set_work_mode`, `new_agent`, `apply_update`, `cloudflare_setup_start`, `report_issue` 등)만 파싱해 `[실행]`/`[취소]` 카드로 렌더링합니다.
- **허용 목록은 두 곳에 있다:** `hub.cjs`의 `ASSISTANT_ACTIONS`(+`report_issue`)와 `index.html`의 `splitAssistantActions`. 동작을 추가할 때 둘을 함께 고쳐야 한다. 전체: `create`, `rename_room`, `set_work_mode`, `room_memo`, `room_ranking`, `new_agent`, `edit_agent`, `pause_agent`, `disconnect`, `login_cli`, `retry_agent`, `refresh_limits`, `remote_share`, `check_update`, `apply_update`, `cloudflare_setup_start`, `report_issue`.
- `report_issue` 카드는 `assistant_issue_url`로 개인정보를 가린 GitHub 새 이슈 주소를 받아 새 탭을 연다. 예전 팝업용 `assistant_ask`·`assistant_config`·`assistant_reset`은 서버에 남아 있지만 화면은 쓰지 않는다. 카드 실행 결과는 `localStorage`(`agentRoomAssistantDone`)에 저장돼 새로고침해도 버튼이 되살아나지 않는다.

## 설계 의도 (왜 이렇게 했나)

- **팝업이 아니라 방 (오퍼스·소네트):** 작은 창은 세션·모델·실행 결과를 따로 관리해야 해서 계속 어색했다(모델을 잘못 말하고, 초기화 버튼도 없었음). 일반 방 기능을 그대로 쓰게 했다.
- **설정 변경은 확인 카드로만 (오퍼스):** 채팅 글은 권한이 아니라는 원칙. 도우미는 제안만 하고, 사용자가 [실행]을 눌러야 적용된다. 허용 목록 밖의 동작은 실행하지 않는다.
- **진단 먼저 (오퍼스):** "덜 끝났다면 눌러보세요" 같은 조건부 답이 사용자에게 "대충 던진다"는 지적을 받았다. 실제 상태를 근거로 무엇이 왜 막혔는지 말하게 했다.

- **작은 팝업이 아니라 일반 방으로 만든 이유:** 처음엔 💬 팝업 창이었는데, 별도 세션·모델 설정·실행 결과를 따로 관리해야 해서 계속 어색했다(사용자가 "방 생성 기능으로 만드는 게 편하다"고 요청). 방이면 모델 선택, 새 대화, 기록 보기를 기존 방 기능 그대로 쓴다. 되돌려서 팝업으로 다시 만들지 말 것.
- **설정 변경은 [실행] 카드로만 하는 이유:** 방에 적힌 글(에이전트 답이든 사용자 글이든)은 권한이 아니다. 에이전트가 제안만 하고, 실제 실행은 사용자가 카드의 [실행]을 눌러 브라우저에서 `/control`을 호출할 때만 일어난다. 채팅으로 "해"라고 써도 실행되지 않는다. 허용 목록을 둔 것도 파일 수정·방 삭제 같은 위험한 동작을 도우미가 건드리지 못하게 하려는 것이다.
- **공통 지침에 앱 상태 요약을 넣는 이유:** 도우미 에이전트는 허브 내부를 직접 읽지 못한다. 열 때 찍은 스냅샷(중계·Cloudflare 설정 상태·자가 진단·최근 오류)을 지침에 넣어 "지금 무엇이 고장인지"를 근거로 답하게 하려는 것이다. 한계는 오래된 스냅샷이라는 점이고, 그래서 💬를 다시 누르면 갱신한다.
- **방을 메모 앞 표시로 식별하는 이유:** DB 컬럼을 새로 추가하면 기존 사용자 DB 마이그레이션 위험이 생겨서 이미 있는 `memo` 필드의 표시(`[설정 도우미 방]`)로 구분했다. 대가는 사용자가 방 설정에서 지침을 저장하면 표시가 지워질 수 있다는 것이고, 💬 재클릭으로 복구된다.
- **카드 실행 결과를 `localStorage`에 저장하는 이유:** 메시지는 바뀌지 않고 화면은 자주 다시 그려진다. 저장하지 않으면 새로고침 때 이미 실행한 카드의 버튼이 되살아나 같은 동작을 두 번 실행할 수 있다.
- **Alt+클릭은 질문을 입력창에 채우기만 하는 이유:** 화면의 요소 이름이 개인 정보를 담을 수 있어서, 전송은 사용자가 내용을 확인하고 직접 누르게 했다.
- **이슈 주소를 허브가 만드는 이유:** 이메일, 사용자 폴더 경로, 긴 토큰 모양 문자열을 가리는 처리를 서버 한 곳(`issueUrl`)에 모아서, 에이전트가 쓴 본문이 그대로 GitHub에 올라가는 일을 막는다.
- **빈 길잡이 방에 일반 시작 안내를 띄우지 않는 이유 (오퍼스):** 대화가 없는 방에 뜨는 카드(환경 점검, 일반 예시, 방 종류 버튼, 작업 폴더)는 처음 쓰는 사람을 위한 것이다. 길잡이 방은 그 자체가 안내라서 같은 카드가 뜨면 중복이고, 방 종류 버튼은 엉뚱한 방을 만들게 한다(사용자 지적). 그래서 `isAssistantRoom(selected)`이면 사용법 질문 예시 3개만 있는 짧은 카드를 대신 보여 준다. 예시는 일반 방 예시와 똑같이 누르면 바로 보낸다.
- **길잡이 방에는 "➕ 다른 AI 의견도 듣기"를 띄우지 않는 이유 (사용자 지적):** 그 버튼은 일반 방에서 AI 하나가 처음 답한 뒤 여러 AI 경험을 권하는 것이다. 길잡이 방은 앱 사용법 안내용이라 AI를 더 부를 이유가 없고, 오히려 헷갈린다. `renderHistory`에서 `isAssistantRoom(selected)`이면 건너뛴다.
- **카드 실행이 끝나면 방에 `[실행 결과]`를 자동으로 보내는 이유 (오퍼스, 사용자 요청):** 카드 안의 작은 "✓ 실행함" 표시만으로는 끝났는지 놓치기 쉽다. `assistantProposalCards`의 `done()`은 카드를 닫고, 길잡이 방이면 `user_message`로 `[실행 결과] 요약 → 결과`를 보낸다. 길잡이는 지침에 따라 "끝났어요 / 진행 중 / 실패"를 먼저 말하고 다음 할 일 하나를 안내한다. 매 턴 상태를 새로 찍으므로 결과를 근거로 말할 수 있다. 취소와 이슈 제보(브라우저에서 사용자가 마무리)는 보내지 않는다. Cloudflare 카드는 `working` 동안 최대 약 10분 따라가고, `login`이면 버튼을 띄운 채 기다렸다가 최종 단계에서 보낸다.
- **CLI 버전은 기록만 하는 이유 (`cli-versions.cjs`):** `readVersions(cli.json)`이 각 CLI의 `--version`을 10분 캐시로 읽어 자가 진단과 이슈 제보에 남긴다. CLI는 자동 업데이트가 잦아서 "검증한 범위 밖" 경고를 띄우면 문제가 없을 때도 비개발자를 불안하게 만든다. 그래서 경고는 CLI가 인자를 거부하는 것 같은 알려진 불일치 증상(`looksLikeVersionMismatch`)이 나올 때만 띄운다. v1.0.38의 `--sandbox` 거부와 읽기 전용 문제가 계기다.
- **새 PC 첫 실행 상태를 `/state`로 내리는 이유 (오퍼스, `hub.cjs`):** 준비가 안 된 새 PC에서는 "설치 창을 열었다"와 "설치가 끝났다"를 구분하지 못하면 사용자가 설치 중인지 실패했는지 알 수 없다(사용자 친구 환경 점검에서 나온 문제). 그래서 상태를 세 단계로 나눈다.
  - `cliSetup:{codex|claude|agy:{installed,installing,checkedAt}}`: `installed`는 `detectClis()`가 실행 파일을 다시 찾았을 때만 `true`다. `installing`은 `install_cli`로 창을 연 뒤 15분 동안만 `true`다.
  - `gitBash:{found,path,installing}`: Claude Code는 Windows에서 Git Bash가 없으면 시작하지 않는다.
  - `install_cli`를 누르면 `watchCliInstall`이 20초마다 다시 감지하고, 찾으면 감시를 멈추고 화면을 갱신한다. 응답의 `started:true`는 창을 열었다는 뜻일 뿐이다.
- **Git Bash를 따로 찾는 이유:** `CLAUDE_CODE_GIT_BASH_PATH`, `Program Files`·`Program Files (x86)`·`%LOCALAPPDATA%\Programs` 아래 `Git\bin\bash.exe`, PATH에 있는 `git.exe`에서 추정한 `..\bin\bash.exe` 순서로 찾는다. 마지막 방법은 휴대용 Git이나 다른 위치에 설치한 Git을 잡기 위한 것이다. Claude가 감지되면 자가 진단에 `gitbash` 항목이 생긴다. 이 항목의 동작은 `install_cli` + `provider:'git'`이다. 실행 중 주입은 `managed-codex.cjs`의 `findGitBash`(수소)가 맡는다.
- **Claude 설치를 winget 실패 시 npm으로 넘기는 이유:** winget이 있어도 원본 약관 동의, 스토어 정책, 네트워크 문제로 실패하는 PC가 있다. 예전에는 winget이 있으면 결과와 상관없이 거기서 끝났다. 이제 `$LASTEXITCODE`가 0이 아니면 같은 창에서 `npm install -g @anthropic-ai/claude-code`를 실행한다. Git Bash가 없으면 같은 창에서 `Git.Git`도 먼저 설치한다.
- **사용 길잡이를 개발 모드로 돌리는 이유 (오퍼스, 사용자 요청):** 길잡이가 설명만 하면, 새 PC에서 설치 점검이나 CLI·Git 설치처럼 실제로 해야 할 일을 사용자가 직접 해야 한다. 그래서 개발 모드로 돌려 점검과 수정을 직접 실행하게 했다. 위험한 명령은 승인 카드로 묻고, 앱 설정은 여전히 액션 카드로만 바꾸며, Agent Room 프로그램 파일은 고치지 않는다. 기존 길잡이 방은 허브 시작 시 `migrateAssistantDevMode`가 한 번만 바꾼다. 표시 파일 `local/assistant-dev-mode`가 있으면 다시 바꾸지 않아서, 사용자가 대화 모드로 되돌리면 그대로 둔다. v1.0.74~75에서는 💬 버튼으로 길잡이를 다시 열 때만 바뀌어, 업데이트한 PC의 길잡이가 대화 모드로 남았다.
- **CLI가 0개일 때 길잡이 방에 고정 안내를 남기는 이유:** CLI가 없으면 길잡이 에이전트도 대답할 수 없어서 방이 조용히 멈춘다. `ensureAssistantRoom`은 이때 `system:setup:<room>` 작성자로 설치·로그인 순서를 남긴다. 이 안내는 에이전트에게 전달되지 않고 턴도 만들지 않는다. 마지막 메시지가 이미 이 안내이면 다시 남기지 않는다.

> 상위 목차: [ARCHITECTURE.md](../../ARCHITECTURE.md)

- **실시간 읽기 조회 전용 명령어 (`[[TOOL:agent_status {}]]`, `[[TOOL:recent_errors {"lines":15}]]`):** `사용 길잡이`는 대화 모드(파일·셸 도구 없음)이므로, 스냅샷에 최근 `hub-errors.log` 5줄을 함께 싣고 필요 시 `runTextRoomTool`의 `agent_status`(전체 방 에이전트·`last_cli_error`·`serviceStatus`·`limits`)와 `recent_errors`(민감정보 마스킹된 `hub-errors.log` + 최근 실패 턴)를 직접 조회할 수 있게 했다.

- **Cloudflare 로그인 안내:** 상태 스냅샷의 Cloudflare 설정 `phase`가 `login`이면 길잡이가 사용자가 할 일(버튼 누르기, 로그인 또는 무료 가입, Allow 승인)을 먼저 짧게 설명한다(`assistantRoomMemo`). 길잡이가 제안하는 `cloudflare_setup_login` 카드나 카드 안의 `Cloudflare 로그인 창 열기` 버튼을 사용자가 눌러야 브라우저가 열린다. 자세한 이유는 `05-remote-push.md` §5.2.
- **설치 점검 도구를 따로 둔 이유 (`setup-check.cjs`):** 설치를 맡은 AI가 설정만 하고 실제 답이나 방 합류 없이 끝내는 일이 있었다. `doctor`(환경), `test-message --provider`(실제 답 왕복), `adopt-self --provider [--session]`(설치한 AI의 세션을 `설치 도우미` 방에 합류, 고르기 애매하면 거부)가 한국어 안내와 마지막 JSON 요약, 종료 코드로 성공 여부를 남긴다. 화면과 같은 `/control`을 `local/hub.json`·`local/browser-key`로 호출하며, 어느 세션을 넣었는지는 `local/setup-check.json`에 적는다. 회귀 테스트: `setup-check-test.cjs`.
- **열려 있는 Claude 세션은 갈래로 이어 쓰기 (v1.0.115, A-6):** `adopt-self`나 "CLI 바로 열기"로 같은 Claude 세션을 사용자 창과 방이 동시에 쓰면, 두 프로세스가 같은 세션 파일에 서로 다른 갈래를 덧붙여 방은 방에서 한 말을 잊고 창은 방의 대화를 못 본다(VM 실기 `CLAUDE777`). `managed-codex.cjs`의 `claudeSessionOpenElsewhere`가 `~/.claude/sessions/<pid>.json`에서 같은 세션 ID를 쓰는 살아 있는 창(entrypoint가 `sdk-cli`가 아닌 것, 즉 우리 `--print` 실행 제외)을 찾으면 `--resume <id> --fork-session`으로 이어 쓴다. 허브는 결과의 새 세션 ID를 저장하므로 다음 턴부터는 그 갈래를 그대로 이어 쓰고, 창의 세션 파일은 건드리지 않는다. 검사: `claude-fork-test.cjs`.
- **npm 설치 Claude Code 및 Antigravity 세션 경로 감지 보강:** `@anthropic-ai/claude-code` npm 패키지가 `cli.js` 대신 `bin/claude.exe`(`claude.cmd`)로 배포되므로 `setup.ps1`(`Find-AgentCli`)과 `managed-codex.cjs`(`cliCommand`)가 `npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe`와 `claude.cmd` 경로를 함께 찾는다. `findGitBash()`도 `hub.cjs` `gitBashState`와 동일하게 `PATH`의 `git.exe` 기준 휴대용 Git 경로를 확인한다. `hub.cjs` `discoverSessions('agy')`(`readAgySessionMeta`)는 `.gemini/antigravity-cli/conversations/<id>.db`(`executor_metadata` protobuf `file:///` URI)와 `annotations/<id>.pbtxt`에서 작업 폴더·제목·최신 수정 시각을 읽어 `adopt-self --provider agy`가 현재 프로젝트 세션을 정확히 식별하고 내부 `/plan` 판정 세션은 후보에서 제외한다.

# Agent Room 원격 연결 안내 (직접 서버 · Cloudflare Workers + D1)

원격 연결은 선택 기능입니다. 먼저 PC에서 Agent Room을 열고 에이전트 한 명에게서 답변을 받아 보세요. Windows ZIP만 풀어서는 휴대폰 연결이 자동으로 만들어지지 않습니다.

| 원하는 사용 방식 | 준비할 것 |
| --- | --- |
| 같은 네트워크의 휴대폰에서 PC에 연결 | PC 앱의 직접 서버 설정. PC가 켜져 있고 서로 접근할 수 있어야 합니다. |
| 외부에서도 접속하고 PC가 꺼진 동안 메시지를 남기기 | 별도 Cloudflare 계정으로 Workers + D1 설정. PC가 다시 연결돼야 에이전트가 메시지를 처리합니다. |

두 경로를 모두 설정하면 직접 연결과 원격 호스팅을 함께 사용할 수 있습니다. 네트워크 상황에 따라 실제 접속 경로가 달라질 수 있으므로 휴대폰에서 메시지 왕복을 확인하세요.

## 원격 연결 작업을 맡은 GPT/Codex

1. 이미 연결된 원격 설정이 있는지 확인하고 그대로 재사용하세요. 기존 Worker·D1·비밀번호를 임의로 삭제하거나 새 리소스로 교체하지 않습니다.
2. PC 앱에서 첫 답변을 받을 수 있는지 먼저 확인한 뒤, 아래 자동 설정을 따라갑니다. Cloudflare 로그인과 권한 승인, 이메일 확인은 계정 소유자가 브라우저에서 직접 진행합니다.
3. 설정 완료 표시만으로 끝내지 말고 공유할 방을 확인한 뒤 휴대폰에서 메시지를 보내 PC에 저장되고 답이 돌아오는지 확인합니다. 접근할 수 없는 기기나 확인하지 못한 단계는 미확인으로 보고합니다.
4. 원격 소유자 링크, 비밀번호, 장치 키와 설정 파일 내용은 대화나 공개 문서에 붙여 넣지 않습니다.

## 1. 직접 서버 (PC 허브 · PWA)
- PC 앱 왼쪽 아래 **⚙ 설정 → 원격 연결**에서 **직접 서버** 또는 **둘 다**를 선택하고 저장합니다.
- 화면의 접속 링크를 본인 휴대폰에서 엽니다. 저장 후 앱 재시작이 필요하다는 안내가 뜨면 재시작하세요. 링크가 보이지 않으면 PC의 네트워크 연결을 확인합니다.
- 이 링크에는 접속 권한이 들어 있습니다. LAN의 `http://` 접속은 암호화되지 않으므로 신뢰할 수 있는 네트워크에서만 사용하고 링크를 다른 사람에게 전달하지 마세요. HTTPS 터널을 사용한다면 이 PC의 실제 허브 포트와 접근 범위를 확인하세요.

## 2. Cloudflare Workers + D1 원격 호스팅 (PC 꺼짐 대비)
PC가 꺼져 있을 때도 폰에서 이전 대화를 보고 메시지를 예약 전송하려면 개인 Cloudflare 무료 계정으로 Worker + D1을 배포합니다.

### 앱에서 자동 설정

1. 설치한 PC에서 **설정 → 원격 연결 → Cloudflare 자동 설정**을 누릅니다. Node.js와 함께 설치한 npm을 이용해 Wrangler를 준비하므로 인터넷 연결이 필요합니다. npm을 찾지 못한다면 npm이 포함된 Node.js 설치를 확인하고 앱을 다시 시작하세요.
2. 브라우저가 열리면 Cloudflare에 로그인하고 권한을 승인합니다. 계정이 여러 개면 앱에서 사용할 계정을 선택합니다. 이미 등록된 workers.dev 이름은 그대로 사용합니다. 이메일 확인이나 대시보드 등록이 필요한 계정은 화면의 안내를 완료한 뒤 **설정 이어서 하기**를 누릅니다.
3. 앱이 이 설치 전용 Worker와 D1을 만들고 인증과 DB 응답을 확인하면 기존 원격 설정을 새 주소로 전환합니다. **비밀번호 포함 원격 접속 링크 복사**를 눌러 본인 폰에서 엽니다. 링크를 가진 사람은 원격 소유자로 로그인할 수 있습니다. 공유할 방은 기존 원격 방 설정에서 고릅니다.

4. PC와 휴대폰에서 같은 방을 열고 휴대폰으로 짧은 메시지를 보내세요. PC에서 메시지와 에이전트 답변을 확인한 뒤 휴대폰에도 답변이 돌아오는지 봅니다. 화면에 Site 접수만 보이면 아직 PC 저장 확인이 끝난 것이 아닙니다. 알림을 사용하려면 휴대폰에서 별도로 알림 권한을 허용하고 시험 알림이 실제로 표시되는지 확인하세요.

로그인 창이 열리지 않거나 승인이 만료되면 PC 앱의 안내에 따라 로그인 창을 다시 열고 승인합니다. workers.dev 등록·이메일 확인 요청이 나오면 해당 설정을 마친 후 **설정 이어서 하기**를 누르세요. 설정 오류가 계속되면 화면의 오류 문구를 확인하되 비밀번호나 접속 링크는 공유하지 마세요.

설정 진행 정보와 생성한 키는 PC 데이터 폴더의 `local/cloudflare-setup.json`에 저장합니다. 중단 뒤 같은 계정에서 다시 시작하면 기존 리소스와 키를 재사용합니다.

### PowerShell로 수동 배포

1. Windows ZIP을 푼 폴더에서 PowerShell을 열고 아래 명령을 실행합니다:
   ```powershell
   cd "설치폴더\app\remote-site\cloudflare"
   .\deploy.ps1
   ```
   - 처음 실행 시 Cloudflare 로그인, D1 데이터베이스(`agent-room-db`) 생성, `wrangler.toml` 생성, `REMOTE_DEVICE_KEY`·`REMOTE_ACCESS_PASSWORD` 시크릿 등록, D1 마이그레이션, Worker 배포까지 자동으로 진행됩니다. (자세한 내용은 `app\remote-site\cloudflare\README.md` 참고)
2. PC 앱 **⚙ 설정 → 원격 연결**에서 **원격 호스팅** 또는 **둘 다**를 선택하고 아래 값을 입력합니다.
   - **Cloudflare Worker 주소:** 실제 배포 결과에 표시된 `https://<worker>.<subdomain>.workers.dev`
   - **REMOTE_DEVICE_KEY:** `deploy.ps1` 실행 시 출력된 64자리 장치 키
   - **Cloudflare 접속 비밀번호:** `REMOTE_ACCESS_PASSWORD` (직접 서버 PWA에서 PC가 꺼졌을 때 자동 전환용)
3. 저장 후 상태가 **실행 중**인지 확인하고, 공유할 방의 방 설정에서 **원격 공유 켜기**를 선택합니다. (또는 **모든 방 항상 공유** 체크)

## 3. 수동 중계 진단
앱에서 관리하는 중계를 끈 상태에서 설치 폴더의 `app` 디렉터리에서 PowerShell로 직접 시험할 수 있습니다.

```powershell
$site = Read-Host 'Cloudflare Worker 주소'
$room = Read-Host '테스트 방 이름 또는 ID'
$key = Read-Host 'Worker에 등록한 REMOTE_DEVICE_KEY' -AsSecureString
try {
  $env:AGENT_ROOM_DEVICE_KEY = [pscredential]::new('agent-room', $key).GetNetworkCredential().Password
  node .\remote-sync.cjs $site $room
} finally {
  Remove-Item Env:AGENT_ROOM_DEVICE_KEY -ErrorAction SilentlyContinue
}
```

## 4. 검증
- `node remote-site/smoke-test.mjs`로 권한 검사, 양방향 대기열, 방 분리, 중복 방지를 로컬에서 검증할 수 있습니다.

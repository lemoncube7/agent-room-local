# 휴대폰 쪽 검증: Android 에뮬레이터 (소네트 5.5)

상태 표기: **미검증 / 통과 / 실패**. **SDK와 AVD `AR-Pixel`은 설치해 두었고(2026-12-10, `E:\Android`, 약 3.4GB), 에뮬레이터 실행과 아래 시험은 아직 하지 않았다(사용자가 "받아만 놓고 시험은 하지 말라"고 함).** 시험을 시작하라고 하면 아래 2번부터 진행한다.

## 왜 에뮬레이터인가
- 휴대폰 항목(PWA 설치, 터치 조작, 닫힌 앱 Web Push, 알림 버튼)은 VirtualBox의 Windows VM으로 볼 수 없어서 지금까지 전부 미검증이었다.
- Google Play 서비스가 들어 있는 이미지를 쓰면 Chrome 웹 푸시(FCM)가 실제 폰처럼 동작하고, `adb`로 탭·스와이프·스크린샷을 자동화할 수 있다.

## 이 PC 확인 결과 (미리 확인함)
- 하이퍼바이저 켜짐, CPU 가상화 지원. Java(Temurin 25)는 이미 설치됨. Android SDK·`adb`·`emulator`는 없음.
- 디스크 여유: `E:` 93GB, `C:` 124GB. 설치 위치는 `E:\Android`로 한다(약 6~8GB).
- 첫 시도는 사용자 요청으로 중단했고 두 번째 시도에서 설치가 끝났다(`setup.log`에 `DONE`). 설치된 것: `cmdline-tools`, `platform-tools`, `emulator`, `platforms;android-35`, `system-images;android-35;google_apis_playstore;x86_64`, AVD `AR-Pixel`(`E:\Android\avd`).

## 시작 방법
1. 준비된 스크립트 [android-emulator-setup.ps1](android-emulator-setup.ps1)을 **숨김 창**에서 실행한다(여러 번 실행해도 안전, 진행은 `E:\Android\setup.log`). 내려받기 약 2.5GB.
2. 에뮬레이터를 켠다. `AR-Win11`(VirtualBox) VM이 켜져 있으면 가속이 겹칠 수 있으니 먼저 끈다.
   - `E:\Android\sdk\emulator\emulator.exe -avd AR-Pixel -no-snapshot-save -gpu swiftshader_indirect` (환경 변수 `ANDROID_AVD_HOME=E:\Android\avd`, `ANDROID_SDK_ROOT=E:\Android\sdk`)
   - 사용자가 볼 필요가 없으면 `-no-window`로 숨겨 돌리고 `adb exec-out screencap -p`로 화면을 캡처한다. 창이 필요하면 사용자 바탕화면에 보이게 띄우고 확인한 뒤에 알린다.
3. 에뮬레이터에서 PC(호스트)는 `10.0.2.2`로 접속한다. 원격 Site(Worker 주소)는 그대로 인터넷으로 접속한다.
4. 자동화에 쓰는 명령: `adb shell am start -a android.intent.action.VIEW -d <주소>`, `adb shell input tap X Y`, `adb shell input swipe …`, `adb exec-out screencap -p > 파일.png`, `adb shell pm grant com.android.chrome android.permission.POST_NOTIFICATIONS`, `adb shell dumpsys notification` (알림 확인).
5. 사용자 개입은 없을 것으로 예상한다(Google 계정 로그인 불필요). 계정 로그인이 꼭 필요해지면 그때 한 번에 묶어서 요청한다.

## 확인 항목
시험은 Site가 올라가 있는 원격 주소(비밀번호·키는 기록과 캡처에서 가림)로 한다.

| ID | 절차 | 통과 기준 | 상태 |
|---|---|---|---|
| AND-1 | Chrome으로 원격 주소를 열어 로그인하고 "홈 화면에 추가"로 PWA 설치 | 설치되고 홈 화면 아이콘으로 열린다. 앱 아이콘이 새 이미지다 | 미검증 |
| AND-2 | 작업 카드 격자와 상세 시트를 손가락으로 조작 | 카드(신용카드 비율)가 한 열 또는 두 열로 깨짐 없이 보이고, 누르면 아래 시트가 열리며, 바깥 탭으로 닫힌다. 라이트·다크 모두 읽힌다 | 미검증 |
| AND-3 | 작업 중 칩 누르기 | 에이전트 패널이 아니라 실시간 출력·작업 기록 시트가 열린다 | 미검증 |
| AND-4 | 푸시 허용 후 Chrome을 완전히 종료하고 승인·질문·답변이 생기게 한다 | 알림이 오고, 눌러서 해당 방이 열린다 | 미검증 |
| AND-5 | 승인 알림의 `이번만 허용`·`거부`, 답 알림의 인라인 회신 | 버튼이 보이고 누르면 PC 방에 반영된다. 처리된 뒤 같은 알림이 자동으로 닫힌다 | 미검증 |
| AND-6 | 같은 방에서 PC와 휴대폰이 동시에 글을 보낸다 | 순서가 같고 중복·누락이 없다. 입력창이 키보드에 가려지지 않는다 | 미검증 |

**에뮬레이터로 볼 수 없는 것:** 실제 진동 강도(실제 폰에서 진동 수신은 사용자 확인 완료, `seq 6582`), 제조사별 절전 모드에서 푸시가 늦어지는 현상(이건 실제 폰으로 한 번 확인).

## 기록 양식

### 6차 실제 에뮬레이터 검증 (2026-12-11, 테라)

- **AND-1 통과:** Android 35 Play 이미지의 Chrome으로 원격 Site에 로그인하고 홈 화면에 설치했다. 홈 화면 아이콘으로 `WebappActivity`가 열렸다. 아이콘은 Agent Room 이미지이며 `E:\VMs\shots\terra-android-home-pwa.png`에 보인다. 원격 주소와 비밀번호는 기록하지 않았다.
- **AND-2 부분 확인:** 412×842 CSS 픽셀의 설치된 앱에서 작업 카드 38개를 표시했고, 카드 하나의 상세 시트를 열고 바깥을 눌러 닫았다. 카드 315×199px, 문서 가로 넘침 없음. 조작은 Android에서 실행한 Chrome의 개발자 도구로 한 것이므로 실제 손가락 터치와 전체 카드 상태별 외관은 미검증이다.
- **AND-3 부분 확인:** 진행 중 에이전트의 칩으로 진행 기록 시트를 열었다. 당시 출력이 없어 빈 상태 안내가 보였으므로 실시간 출력의 갱신 자체는 미검증이다. 조작은 개발자 도구로 했다.
- **AND-4 부분 확인:** 첫 구독 시도는 15초 안에 끝나지 않았지만 에뮬레이터를 재시작한 뒤 재시도해 성공했다. Site 시험 푸시가 실제로 도착했고 알림창에 `시험 알림`과 `Site에서 보낸 백그라운드 알림입니다`가 표시됐다(`E:\VMs\shots\terra-android-push.png`). 알림을 누르면 Chrome이 열렸다. Chrome 완전 종료 후 승인·질문·답변 푸시 각각과 해당 방 이동은 미검증이다. 시험 구독은 끝난 뒤 해제했다.
- **AND-5 미검증:** 실제 승인 알림과 허용·거부 버튼의 PC 반영은 시험하지 않았다.
- **AND-6 통과:** 에이전트가 없는 임시 방에서 호스트와 에뮬레이터가 거의 동시에 보낸 메시지 두 개가 양쪽에 각각 한 번씩 같은 순서로 표시됐다(호스트 seq 7142, 7143). 실제 ADB 탭으로 키보드를 열었을 때 입력창 하단은 뷰포트 안에 있었다. 임시 방은 삭제했다.
- 에뮬레이터만 종료했으며 기존 `emulator-5562`는 건드리지 않았다. 실기 휴대폰과 별도 네트워크 간 검증은 아니다.
```
ID:
날짜 / 앱 버전 / Site 버전 / 에뮬레이터 이미지(android-35 Play):
한 일(adb 명령 또는 화면 조작):
본 것(화면 문구, 캡처 파일명, dumpsys 결과 몇 줄):
상태: 통과 | 실패 | 미검증
후속(원인 추정은 추정이라고 표시):
```

## 보류 기록 (2026-12-11, 하이쿠)

- AND-1~6은 이번 재시험에서 **실행하지 않음**. 사용자 지시("받아만 놓고 시험은 하지 말라")가 유효하다고 판단. 사용자가 시작을 말하면 이 문서의 2번부터 진행한다. 상태는 모두 **미검증** 그대로.

## 5차 (#124) 기록

- **AR-Pixel 부팅: 통과.** `emulator.exe -avd AR-Pixel -no-window -no-audio -gpu swiftshader_indirect`로 띄워 `adb`에서 `emulator-5554 device`, `sys.boot_completed=1` 확인 후 `emu kill`로 종료. 증거는 실행 콘솔 출력(`booted: True`). 같은 PC의 `emulator-5562`(offline)·PID 16768은 이번에 띄우지 않은 기존 인스턴스라 건드리지 않음.
- **AND-1~6: 미검증.** AND-1(Chrome 로그인·PWA 설치)은 원격 사이트 로그인이 필요하고, AND-4·5(푸시 알림)는 외부 서비스로 발송하는 작업이라 실행 전에 확인을 받아야 함. AND-2·3·6은 에뮬레이터 UI 조작 경로를 아직 정하지 않음.
- 확인 요청: AND-4·5를 진행할 때 실제 푸시 발송을 허용할지, 그리고 AND-1에 쓸 원격 사이트 계정을 `remote-config.json`에서 써도 되는지.

# Android 에뮬레이터(휴대폰 쪽 검증용) 준비 스크립트. 아직 실행하지 않았다(사용자 요청으로 준비만 해 둠).
# 실행: powershell -NoProfile -ExecutionPolicy Bypass -File android-emulator-setup.ps1
# 결과: E:\Android\sdk 에 SDK, E:\Android\avd 에 AVD 'AR-Pixel'. 진행 기록은 E:\Android\setup.log.
# 디스크 약 6~8GB, 내려받기 약 2.5GB. 여러 번 실행해도 안전하다(이미 받은 것은 건너뜀).
$ErrorActionPreference='Stop'
$root='E:\Android\sdk'
$log='E:\Android\setup.log'
New-Item -ItemType Directory -Force $root | Out-Null
function Log($m){ "$(Get-Date -Format s) $m" | Add-Content $log }
try{
  $env:JAVA_HOME=(Get-ChildItem 'C:\Program Files\Eclipse Adoptium' -Directory | Sort-Object Name -Descending | Select-Object -First 1).FullName
  $sm="$root\cmdline-tools\latest\bin\sdkmanager.bat"
  if(-not (Test-Path $sm)){
    Log 'download cmdline-tools'
    $zip='E:\Android\cmdline-tools.zip'
    # 큰 파일이라 진행 표시를 끄면 훨씬 빠르다.
    $ProgressPreference='SilentlyContinue'
    Invoke-WebRequest 'https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip' -OutFile $zip -UseBasicParsing
    Expand-Archive $zip "$root\tmp" -Force
    New-Item -ItemType Directory -Force "$root\cmdline-tools" | Out-Null
    Move-Item "$root\tmp\cmdline-tools" "$root\cmdline-tools\latest" -Force
    Remove-Item "$root\tmp" -Recurse -Force
    Remove-Item $zip -Force
  }
  Log 'licenses'
  1..40 | ForEach-Object { 'y' } | & $sm --sdk_root=$root --licenses *>> $log
  Log 'install packages'
  & $sm --sdk_root=$root 'platform-tools' 'emulator' 'platforms;android-35' 'system-images;android-35;google_apis_playstore;x86_64' *>> $log
  Log 'create avd'
  $env:ANDROID_AVD_HOME='E:\Android\avd'
  New-Item -ItemType Directory -Force $env:ANDROID_AVD_HOME | Out-Null
  'no' | & "$root\cmdline-tools\latest\bin\avdmanager.bat" create avd -n AR-Pixel -k 'system-images;android-35;google_apis_playstore;x86_64' -d pixel_6 --force *>> $log
  Log 'DONE'
}catch{ Log ("FAILED: "+$_.Exception.Message); throw }

param(
    [ValidatePattern('^(latest|v\d+\.\d+\.\d+)$')][string]$Tag = 'latest',
    [int]$HubId = 0,
    [string]$NodePath = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$stage = Join-Path ([IO.Path]::GetTempPath()) ('agent-room-update-' + [guid]::NewGuid())
$files = @('hub.cjs','db.cjs','limits.cjs','updater.cjs','bridge.cjs','codex-ipc.cjs','managed-codex.cjs','codex-app-server.cjs','index.html','setup.ps1','start.ps1','update.ps1','launcher.cs','build-exe.ps1','Start Agent Room.cmd','README.md','LICENSE','SECURITY.md','CHANGELOG.md','VERSION','smoke-test.cjs','native-chat.ps1','remote-sync.cjs','REMOTE-SETUP.md','HANDOFF.md','bind-desktop.cjs','handoff.cjs')
$applied = [Collections.Generic.List[string]]::new()
$restart = $false
$failed = $false
$newHub = $null
$keepBackup = $false
$oldVersion = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'VERSION') -Raw).Trim()
if (-not $NodePath) { $NodePath = (Get-Command node.exe -ErrorAction Stop).Source }
if (-not $Tag -or $Tag -eq 'latest') {
    $latestRel = Invoke-RestMethod -Uri 'https://api.github.com/repos/lemoncube7/agent-room-local/releases/latest' -Headers @{'User-Agent'='agent-room-updater'} -TimeoutSec 20
    $Tag = [string]$latestRel.tag_name
    if ($Tag -notmatch '^v\d+\.\d+\.\d+$') { throw '최신 릴리스 태그를 확인하지 못했습니다.' }
    if ($Tag.Substring(1) -eq $oldVersion) { Write-Output ('이미 최신 버전(v' + $oldVersion + ')입니다.'); exit 0 }
}

function Start-RoomHub {
    $hubScript = Join-Path $PSScriptRoot 'hub.cjs'
    $inJob = $false
    try {
        Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class ArHubJob { [DllImport("kernel32.dll")] public static extern bool IsProcessInJob(IntPtr h, IntPtr j, out bool r); }' -ErrorAction Stop
        [void][ArHubJob]::IsProcessInJob([Diagnostics.Process]::GetCurrentProcess().Handle, [IntPtr]::Zero, [ref]$inJob)
    } catch { }
    if ($inJob) {
        try {
            $tn = 'AgentRoomHub_' + [guid]::NewGuid().ToString('N').Substring(0,8)
            $conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
            $act = New-ScheduledTaskAction -Execute $conhost -Argument ('--headless "' + $NodePath + '" "' + $hubScript + '"') -WorkingDirectory $PSScriptRoot
            $set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
            Register-ScheduledTask -TaskName $tn -Action $act -Settings $set -Force | Out-Null
            Start-ScheduledTask -TaskName $tn
            for ($i = 0; $i -lt 60; $i++) {
                Start-Sleep -Milliseconds 250
                $st = (Get-ScheduledTask -TaskName $tn -ErrorAction SilentlyContinue).State
                $lr = (Get-ScheduledTaskInfo -TaskName $tn -ErrorAction SilentlyContinue).LastTaskResult
                if ($st -eq 'Running' -or ($lr -ne $null -and $lr -ne 267011)) { break }
            }
            Start-Sleep -Milliseconds 400
            Unregister-ScheduledTask -TaskName $tn -Confirm:$false -ErrorAction SilentlyContinue
            $escHub = [regex]::Escape($hubScript)
            $started = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ProcessId -ne $HubId -and $_.CommandLine -match $escHub } | Sort-Object CreationDate -Descending | Select-Object -First 1
            if ($started) { return (Get-Process -Id ([int]$started.ProcessId) -ErrorAction Stop) }
        } catch { }
    }
    Start-Process -FilePath $NodePath -ArgumentList ('"' + $hubScript + '"') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
}

function Wait-RoomHub($process, [string]$expectedVersion) {
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline -and -not $process.HasExited) {
        try {
            $hubUrl = if ($hubConfig -and $hubConfig.url) { $hubConfig.url } else { 'http://127.0.0.1:4317' }
            $headers = if ($hubConfig -and $hubConfig.token) { @{Authorization='Bearer ' + $hubConfig.token} } else { @{} }
            $state = Invoke-RestMethod -Uri ($hubUrl + '/state') -Headers $headers -TimeoutSec 2
            if ($state.version -eq $expectedVersion -and $state.PSObject.Properties['rooms'] -and -not $process.HasExited) { return $true }
        } catch { }
        Start-Sleep -Milliseconds 500
    }
    return $false
}
try {
    $hub = if ($HubId -gt 0) { Get-Process -Id $HubId } else {
        $esc = [regex]::Escape((Join-Path $PSScriptRoot 'hub.cjs'))
        $m = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match ('(?:^|\s)"?' + $esc + '"?(?:\s|$)') } | Select-Object -First 1
        if ($m) { Get-Process -Id $m.ProcessId -ErrorAction SilentlyContinue } else { $null }
    }
    $zip = Join-Path $stage 'update.zip'
    $unpacked = Join-Path $stage 'unpacked'
    $backup = Join-Path $stage 'backup'
    [void][IO.Directory]::CreateDirectory($backup)
    $zipName = "Agent-Room-$Tag-Windows.zip"
    $sumsFile = Join-Path $stage 'SHA256SUMS.txt'
    Write-Output '업데이트 패키지를 내려받는 중...'
    Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/lemoncube7/agent-room-local/releases/download/$Tag/$zipName" -OutFile $zip -TimeoutSec 60
    Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/lemoncube7/agent-room-local/releases/download/$Tag/SHA256SUMS.txt" -OutFile $sumsFile -TimeoutSec 30
    Write-Output '업데이트 패키지 SHA-256 해시를 검증하는 중...'
    $expectedHash = $null
    foreach ($line in (Get-Content -LiteralPath $sumsFile -Encoding utf8)) {
        if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
            if ($Matches[2] -eq $zipName) { $expectedHash = $Matches[1].ToLowerInvariant(); break }
        }
    }
    if (-not $expectedHash) { throw "SHA256SUMS.txt에서 $zipName 해시를 찾을 수 없습니다." }
    # Get-FileHash는 일부 PC(PowerShell 7과 5.1이 섞여 PSModulePath가 꼬인 환경 등)에서 함수가 로드되지 않아
    # "인식되지 않습니다" 오류가 났다. .NET으로 직접 계산해 모듈 로드에 기대지 않는다.
    $sha = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($zip)
    try { $actualHash = (-join ($sha.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') })) } finally { $stream.Dispose(); $sha.Dispose() }
    if ($actualHash -ne $expectedHash) { throw "업데이트 패키지 SHA-256 해시가 일치하지 않습니다." }
    Write-Output '업데이트 패키지를 검증하는 중...'
    # Expand-Archive도 스크립트 모듈이라 Get-FileHash와 같은 이유로 로드되지 않을 수 있어 .NET으로 푼다.
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $unpacked)
    $payloadRoot = Join-Path $unpacked 'Agent-Room'
    $payload = if (Test-Path -LiteralPath (Join-Path $payloadRoot 'app') -PathType Container) { Join-Path $payloadRoot 'app' } else { $payloadRoot }
    $exeSourceRoot = $payloadRoot
    $exeTargetDir = if ((Split-Path -Leaf $PSScriptRoot) -eq 'app') { Split-Path -Parent $PSScriptRoot } else { $PSScriptRoot }
    if ((Get-Content -LiteralPath (Join-Path $payload 'VERSION') -Raw).Trim() -ne $Tag.Substring(1)) { throw '내려받은 릴리스 버전이 일치하지 않습니다.' }
    $payloadFiles = @(Get-ChildItem -LiteralPath $payload -Recurse -File | ForEach-Object { $_.FullName.Substring($payload.Length + 1).Replace('\','/') } | Where-Object { $_ -notin @('Agent Room.exe','agent-room.ico') -and -not $_.StartsWith('webview2/') -and -not $_.StartsWith('local/') })
    $files = @($files + $payloadFiles | Select-Object -Unique)
    foreach ($file in $files) {
        if (-not (Test-Path -LiteralPath (Join-Path $payload $file) -PathType Leaf)) { throw "업데이트 파일이 없습니다: $file" }
        $current = Join-Path $PSScriptRoot $file
        if (Test-Path -LiteralPath $current) {
            $bakFile = Join-Path $backup $file
            [void][IO.Directory]::CreateDirectory((Split-Path -Parent $bakFile))
            Copy-Item -LiteralPath $current -Destination $bakFile
        }
    }
    if ($hub -and -not $hub.HasExited) {
        $hubConfig = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'local/hub.json') -Raw | ConvertFrom-Json
        if ($hubConfig.url -notmatch '^http://127\.0\.0\.1:\d+$') { throw '예상하지 못한 Agent Room 주소입니다.' }
        Write-Output 'Agent Room 허브 종료를 기다리는 중...'
        $shutdownDeadline = (Get-Date).AddSeconds(330)
        $announced = $false
        while ($true) {
            try {
                Invoke-RestMethod -Method Post -Uri ($hubConfig.url + '/shutdown_for_update') -Headers @{Authorization='Bearer ' + $hubConfig.token} -ContentType 'application/json' -Body '{}' -TimeoutSec 10 | Out-Null
                $restart = $true
                break
            } catch {
                if ($_.Exception.Response -eq $null -or [int]$_.Exception.Response.StatusCode -ne 409 -or (Get-Date) -gt $shutdownDeadline) { throw }
                if (-not $announced) { Write-Output '허브가 재시작 준비 중입니다. 진행 중인 답변은 재시작 후 이어서 처리됩니다.'; $announced = $true }
                Start-Sleep -Seconds 2
            }
        }
        if (-not $hub.WaitForExit(15000)) {
            try { Stop-Process -InputObject $hub -Force -ErrorAction SilentlyContinue } catch { }
            if (-not $hub.WaitForExit(5000)) { throw 'Agent Room 종료 시간이 초과되어 파일을 교체하지 않았습니다.' }
        }
    }
    Write-Output '새 버전 파일을 설치하는 중...'
    # Crash marker: if the PC loses power mid-install, the hub restores from this backup on its next start.
    $markerFile = Join-Path $PSScriptRoot 'local/update-in-progress.json'
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $markerFile))
    [IO.File]::WriteAllText($markerFile, ([ordered]@{ backup = $backup; files = @($files); updaterPid = $PID; from = $oldVersion; to = $Tag } | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
    foreach ($file in $files) {
        $applied.Add($file)
        $dest = Join-Path $PSScriptRoot $file
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $dest))
        Copy-Item -LiteralPath (Join-Path $payload $file) -Destination $dest -Force
    }
    # Launcher binaries may be locked by the open app window; Windows allows renaming a
    # running file, so move the old one aside and copy the new one in its place.
    foreach ($bin in @('Agent Room.exe','agent-room.ico','webview2/Microsoft.Web.WebView2.Core.dll','webview2/Microsoft.Web.WebView2.WinForms.dll','webview2/WebView2Loader.dll','webview2/LICENSE-WebView2.txt')) {
        $source = if ($bin -eq 'Agent Room.exe' -and (Test-Path -LiteralPath (Join-Path $exeSourceRoot $bin))) { Join-Path $exeSourceRoot $bin } else { Join-Path $payload $bin }
        if (-not (Test-Path -LiteralPath $source)) { continue }
        $target = if ($bin -eq 'Agent Room.exe') { Join-Path $exeTargetDir $bin } else { Join-Path $PSScriptRoot $bin }
        try {
            [void][IO.Directory]::CreateDirectory((Split-Path -Parent $target))
            try { Copy-Item -LiteralPath $source -Destination $target -Force }
            catch {
                Rename-Item -LiteralPath $target -NewName ((Split-Path -Leaf $target) + '.old-' + [guid]::NewGuid().ToString('N'))
                Copy-Item -LiteralPath $source -Destination $target -Force
            }
        } catch { Write-Output ('실행 파일 교체를 건너뜀: ' + $bin) }
    }
    try {
        $projectFile = Join-Path $PSScriptRoot 'local/project.txt'
        $savedProject = if (Test-Path -LiteralPath $projectFile) { (Get-Content -LiteralPath $projectFile -Raw).Trim() } else { $PSScriptRoot }
        if (-not $savedProject -or -not (Test-Path -LiteralPath $savedProject -PathType Container)) { $savedProject = $PSScriptRoot }
        & (Join-Path $PSScriptRoot 'setup.ps1') -Project $savedProject -Apply -SelectProject | Out-Null
    } catch { }
    Write-Output '업데이트된 Agent Room 허브를 시작하고 확인하는 중...'
    $newHub = Start-RoomHub
    if (-not (Wait-RoomHub $newHub ($Tag.Substring(1)))) {
        throw "Agent Room $Tag 응답을 확인하지 못했습니다."
    }
    Remove-Item -LiteralPath $markerFile -Force -ErrorAction SilentlyContinue
    Write-Output "Agent Room $Tag 실행 중입니다."
} catch {
    $failed = $true
    Write-Output ('업데이트 실패 (Update failed): ' + $_.Exception.Message)
    if ($restart) {
        try {
            if ($newHub -and -not $newHub.HasExited) {
                Stop-Process -InputObject $newHub -Force
                if (-not $newHub.WaitForExit(10000)) { throw 'Updated hub did not exit.' }
            }
            if (-not $hub.HasExited -and -not $hub.WaitForExit(20000)) { throw 'Previous hub is still closing.' }
            foreach ($file in $applied) {
                $current = Join-Path $PSScriptRoot $file
                $original = Join-Path $backup $file
                if (Test-Path -LiteralPath $original) {
                    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $current))
                    Copy-Item -LiteralPath $original -Destination $current -Force
                }
                elseif (Test-Path -LiteralPath $current) { Remove-Item -LiteralPath $current }
            }
            $oldHub = Start-RoomHub
            if (-not (Wait-RoomHub $oldHub $oldVersion)) { throw "Previous version $oldVersion did not become healthy." }
            if ($markerFile) { Remove-Item -LiteralPath $markerFile -Force -ErrorAction SilentlyContinue }
            Write-Output "Previous Agent Room version $oldVersion is running."
        } catch {
            $keepBackup = $true
            Write-Output ('Rollback failed: ' + $_.Exception.Message)
            Write-Output "Previous application files are backed up at $backup"
        }
    }
} finally {
    $resolvedStage = [IO.Path]::GetFullPath($stage)
    $tempPrefix = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\agent-room-update-'
    if (-not $keepBackup -and $resolvedStage.StartsWith($tempPrefix,[StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $resolvedStage)) {
        Remove-Item -LiteralPath $resolvedStage -Recurse -Force
    }
}
if($failed){exit 1}

param([switch]$Native, [switch]$Setup, [switch]$Check)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms

$localDir = Join-Path $PSScriptRoot 'local'
$lastProjectFile = Join-Path $localDir 'project.txt'
$recentFile = Join-Path $localDir 'recent-projects.json'
$launcherFile = Join-Path $localDir 'launcher.json'
$expectedVersion = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'VERSION') -Raw).Trim()

function Read-JsonFile($path, $default) {
    if (-not (Test-Path -LiteralPath $path)) { return $default }
    try { return (Get-Content -LiteralPath $path -Raw -Encoding utf8 | ConvertFrom-Json) } catch { return $default }
}

function Save-RecentProject([string]$dir) {
    [void][IO.Directory]::CreateDirectory($localDir)
    $items = @()
    $existing = Read-JsonFile $recentFile @()
    foreach ($p in @($dir) + @($existing)) {
        if ($p -and ($p -is [string])) {
            $trimmed = $p.Trim()
            if ($trimmed -and -not ($items | Where-Object { $_.Equals($trimmed, [StringComparison]::OrdinalIgnoreCase) })) {
                $items += $trimmed
            }
        }
        if ($items.Count -ge 8) { break }
    }
    $utf8 = New-Object Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($recentFile, (ConvertTo-Json -InputObject @($items) -Compress), $utf8)
}

function Save-LauncherConfig([bool]$autoOpen) {
    [void][IO.Directory]::CreateDirectory($localDir)
    $utf8 = New-Object Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($launcherFile, (ConvertTo-Json -InputObject @{ autoOpen = $autoOpen } -Compress), $utf8)
}

# The hub writes its real address to local/hub.json (it may pick another port when 4317 is taken).
# Only a loopback address is accepted; anything else falls back to the default port.
function Get-HubBase {
    try {
        $info = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'local/hub.json') -Raw | ConvertFrom-Json
        if ($info.url -match '^http://127\.0\.0\.1:\d{1,5}$') { return $info.url }
    } catch { }
    return 'http://127.0.0.1:4317'
}

function Get-RoomHub {
    foreach ($base in @((Get-HubBase), 'http://127.0.0.1:4317') | Select-Object -Unique) {
        try {
            # A busy hub can take seconds to answer; a 1 s timeout made the launcher start a second hub on 4318.
            $state = Invoke-RestMethod -Uri ($base + '/state?limit=1&logs=0') -TimeoutSec 10
            if ($state.PSObject.Properties['rooms'] -and $state.PSObject.Properties['members'] -and $state.PSObject.Properties['deliveries']) { return $state }
        } catch { }
    }
}

function Test-RoomHub {
    $hub = Get-RoomHub
    return ($null -ne $hub -and $hub.version -eq $expectedVersion)
}

function Get-LauncherExePath {
    $here = Join-Path $PSScriptRoot 'Agent Room.exe'
    if (Test-Path -LiteralPath $here -PathType Leaf) { return $here }
    return (Join-Path (Split-Path -Parent $PSScriptRoot) 'Agent Room.exe')
}

function Resolve-NodeExe {
    $candidates = New-Object System.Collections.Generic.List[string]
    $seen = New-Object System.Collections.Generic.HashSet[string]([StringComparer]::OrdinalIgnoreCase)
    $add = {
        param([string]$p)
        if (-not [string]::IsNullOrWhiteSpace($p) -and (Test-Path -LiteralPath $p -PathType Leaf)) {
            if ($seen.Add($p)) { [void]$candidates.Add($p) }
        }
    }
    foreach ($cmd in @(Get-Command node.exe -All -ErrorAction SilentlyContinue)) { & $add $cmd.Source }
    try {
        $regPaths = @(
            [Environment]::GetEnvironmentVariable('Path', 'Machine'),
            [Environment]::GetEnvironmentVariable('Path', 'User')
        ) -join ';'
        foreach ($dir in ($regPaths -split ';')) {
            $d = $dir.Trim().Trim('"')
            if ($d) { & $add (Join-Path $d 'node.exe') }
        }
    } catch { }
    foreach ($p in @(
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
        $(if ($env:NVM_SYMLINK) { Join-Path $env:NVM_SYMLINK 'node.exe' }),
        (Join-Path $env:USERPROFILE '.volta\bin\node.exe')
    )) { & $add $p }
    $best = $null
    foreach ($exe in $candidates) {
        $major = try { [int]((& $exe -p "process.versions.node.split('.')[0]") | Select-Object -First 1) } catch { 0 }
        if ($major -ge 24) {
            $dir = Split-Path -Parent $exe
            if ($dir -and -not (($env:PATH -split ';') -contains $dir)) { $env:PATH = "$dir;$env:PATH" }
            return [pscustomobject]@{ Source = $exe; Major = $major }
        }
        if ($major -gt 0 -and (-not $best -or $major -gt $best.Major)) {
            $best = [pscustomobject]@{ Source = $exe; Major = $major }
        }
    }
    return $best
}

function Open-WebFallback([int]$detectedMajor = 0) {
    $url = 'https://nodejs.org/'
    $hasRemoteSite = $false
    try {
        $rc = Get-Content -LiteralPath (Join-Path $localDir 'remote-config.json') -Raw | ConvertFrom-Json
        if ($rc.site -and $rc.site -match '^https?://') { $url = $rc.site; $hasRemoteSite = $true }
    } catch { }
    $reason = if ($detectedMajor -gt 0) {
        "현재 PC에 Node.js v$detectedMajor 이(가) 감지되었지만, Agent Room은 Node.js 24 이상이 필요합니다."
    } else {
        "이 PC에서 Node.js 24 이상을 찾지 못했습니다."
    }
    $nextAction = if ($hasRemoteSite) {
        "Node.js 24가 없어 브라우저에서 원격 페이지로 엽니다."
    } else {
        "Node.js 24가 없어 브라우저에서 Node.js 다운로드 페이지(nodejs.org)를 엽니다.`nNode.js 24를 설치한 뒤 Agent Room.exe를 다시 실행해 주세요."
    }
    try {
        Add-Type -AssemblyName PresentationFramework -ErrorAction SilentlyContinue
        [void][System.Windows.MessageBox]::Show("$reason`n`n$nextAction", 'Agent Room - Node.js 24+ 필요', 'OK', 'Information')
    } catch { }
    Start-Process $url
}

function Open-AgentRoomClient {
    $target = Get-HubBase
    try {
        $hubInfo = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'local/hub.json') -Raw | ConvertFrom-Json
        if ($hubInfo.browserUrl -match '^http://127\.0\.0\.1:\d{1,5}/\?key=') { $target = $hubInfo.browserUrl }
    } catch { }
    if (Test-AppWindow) {
        try {
            Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'webview2') -Filter '*.dll' -File -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue
            $p = Start-Process -FilePath (Get-LauncherExePath) -ArgumentList '--window', $target -PassThru
            if (-not ($p -and $p.WaitForExit(1500) -and $p.ExitCode -ne 0)) { return }
        } catch { }
    }
    Start-Process $target
}

function Test-AppWindow {
    # App window needs the bundled WebView2 SDK files and the WebView2 runtime (built into Windows 11).
    try {
        $mode = (Get-Content -LiteralPath $launcherFile -Raw | ConvertFrom-Json).openMode
        if ($mode -eq 'browser') { return $false }
    } catch { }
    if (-not (Test-Path -LiteralPath (Get-LauncherExePath) -PathType Leaf)) { return $false }
    if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'webview2\Microsoft.Web.WebView2.Core.dll'))) { return $false }
    foreach ($key in 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'HKCU:\Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}') {
        try { $pv = (Get-ItemProperty -LiteralPath $key -ErrorAction Stop).pv; if ($pv -and $pv -ne '0.0.0.0') { return $true } } catch { }
    }
    return $false
}

function Start-AgentRoom([string]$projectDir, [bool]$skipSetupIfConfigured = $false) {
    $node = Resolve-NodeExe
    if (-not $node) { Open-WebFallback 0; return }
    if ($node.Major -lt 24) { Open-WebFallback $node.Major; return }
    if (-not [string]::IsNullOrWhiteSpace($projectDir)) {
        $resolved = (Resolve-Path -LiteralPath $projectDir).Path
        if (-not (Test-Path -LiteralPath $resolved -PathType Container)) {
            throw '선택한 프로젝트 폴더를 찾을 수 없습니다.'
        }
        $needsSetup = -not $skipSetupIfConfigured -or -not (
            (Test-Path -LiteralPath (Join-Path $resolved '.codex\config.toml')) -or
            (Test-Path -LiteralPath (Join-Path $resolved '.mcp.json'))
        )
        if ($needsSetup) {
            & (Join-Path $PSScriptRoot 'setup.ps1') -Project $resolved -Apply -SelectProject | Out-Null
        } else {
            [void][IO.Directory]::CreateDirectory($localDir)
            [IO.File]::WriteAllText($lastProjectFile, $resolved)
        }
        Save-RecentProject $resolved
    } elseif (-not (Test-Path -LiteralPath (Join-Path $localDir 'cli.json') -PathType Leaf)) {
        try { & (Join-Path $PSScriptRoot 'setup.ps1') -Project $PSScriptRoot -DetectOnly | Out-Null } catch { }
    }

    $hubPath = Join-Path $PSScriptRoot 'hub.cjs'
    $running = Get-RoomHub
    if ($running) {
        $escapedHub = [regex]::Escape($hubPath)
        $matching = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
            Where-Object CommandLine -Match ('(?:^|\s)"?' + $escapedHub + '"?(?:\s|$)'))
        if (-not $matching.Count) {
            throw '실행 중인 Agent Room 허브를 재시작하지 못했습니다. 기존 허브를 닫고 다시 열어 주세요.'
        }
        foreach ($proc in $matching) {
            $oldHub = Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue
            if ($oldHub -and -not $oldHub.HasExited) { $oldHub.Kill() }
            if ($oldHub -and -not $oldHub.WaitForExit(5000)) { throw '기존 Agent Room 허브가 종료되지 않았습니다.' }
        }
    }
    if (-not (Test-RoomHub)) {
        $dbErrorFile = Join-Path $localDir 'startup-db-error.txt'
        $startedAt = [DateTime]::UtcNow
        $hub = Start-Process -FilePath $node.Source -ArgumentList ('"' + $hubPath + '"') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
        for ($attempt = 0; $attempt -lt 50 -and -not (Test-RoomHub); $attempt++) {
            if ($hub.HasExited) { break }
            Start-Sleep -Milliseconds 200
        }
        if (-not (Test-RoomHub)) {
            if ($hub.HasExited -and (Test-Path -LiteralPath $dbErrorFile) -and
                (Get-Item -LiteralPath $dbErrorFile).LastWriteTimeUtc -ge $startedAt) {
                throw (Get-Content -LiteralPath $dbErrorFile -Raw -Encoding UTF8)
            }
            throw 'Agent Room 허브를 시작하지 못했습니다. 다른 Agent Room이 이미 실행 중인지, 보안 프로그램이 막고 있지 않은지 확인해 주세요.'
        }
    }
    Open-AgentRoomClient
}

$lastProject = if (Test-Path -LiteralPath $lastProjectFile) { (Get-Content -LiteralPath $lastProjectFile -Raw -Encoding utf8).Trim() } else { '' }
$launcherCfg = Read-JsonFile $launcherFile ([pscustomobject]@{ autoOpen = $false })

if (-not $Check -and -not $Setup -and $launcherCfg.autoOpen -and (-not $lastProject -or (Test-Path -LiteralPath $lastProject -PathType Container))) {
    try {
        Start-AgentRoom -projectDir $lastProject -skipSetupIfConfigured $true
        return
    } catch {
        # Fall through to launcher UI so the user can inspect or change the project.
    }
}

[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Agent Room 시작" Width="590" SizeToContent="Height"
        WindowStartupLocation="CenterScreen" ResizeMode="NoResize"
        Background="#0F1117" Foreground="#E8EAF0" FontFamily="Malgun Gothic, Segoe UI" FontSize="13"
        AllowDrop="True">
  <Border Padding="22,20,22,20">
    <StackPanel>
      <DockPanel Margin="0,0,0,14">
        <TextBlock Text="Agent Room" FontSize="20" FontWeight="SemiBold" Foreground="#E8EAF0"/>
        <TextBlock Name="VersionText" Margin="8,6,0,0" FontSize="12" Foreground="#9AA1B0"/>
        <TextBlock Name="HubBadge" DockPanel.Dock="Right" HorizontalAlignment="Right" VerticalAlignment="Center" FontSize="11" Foreground="#9AA1B0"/>
      </DockPanel>

      <TextBlock Text="작업 프로젝트 폴더 (선택 사항)" FontWeight="SemiBold" Margin="0,0,0,6" Foreground="#D4DAE6"/>
      <Grid Margin="0,0,0,8">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="8"/>
          <ColumnDefinition Width="96"/>
        </Grid.ColumnDefinitions>
        <ComboBox Name="ProjectBox" Grid.Column="0" IsEditable="True" Height="34" VerticalContentAlignment="Center"
                  Padding="8,4" Background="#1E222D" Foreground="#111526" BorderBrush="#2A2F3B"/>
        <Button Name="BrowseBtn" Grid.Column="2" Content="폴더 찾기..." Height="34"
                Background="#1E222D" Foreground="#E8EAF0" BorderBrush="#384362" Cursor="Hand"/>
      </Grid>
      <TextBlock Text="비워 두면 설치 폴더 아래에 방별 작업 폴더를 자동으로 만듭니다."
                 FontSize="11.5" Foreground="#9AA1B0" TextWrapping="Wrap" Margin="0,0,0,12"/>

      <CheckBox Name="AutoOpenCheck" Content="다음부터 바로 열기 (시작 창 건너뛰기)"
                Foreground="#D4DAE6" Margin="0,0,0,6"/>
      <CheckBox Name="AutoStartCheck" Content="Windows 로그인 시 허브를 백그라운드로 자동 시작"
                Foreground="#D4DAE6" Margin="0,0,0,14"/>

      <Border Background="#161922" BorderBrush="#2A2F3B" BorderThickness="1" CornerRadius="8" Padding="10,8" Margin="0,0,0,14">
        <TextBlock Name="EnvSummary" FontSize="11.5" Foreground="#9AA1B0" TextWrapping="Wrap" Text="실행 환경 확인 중..."/>
      </Border>

      <DockPanel>
        <TextBlock Name="StatusText" VerticalAlignment="Center" Foreground="#9AA1B0" FontSize="12" Text="선택한 프로젝트에 Agent Room을 연결합니다."/>
        <StackPanel Orientation="Horizontal" DockPanel.Dock="Right" HorizontalAlignment="Right">
          <Button Name="CancelBtn" Content="닫기" Width="74" Height="34" Margin="0,0,8,0" IsCancel="True"
                  Background="#1E222D" Foreground="#D4DAE6" BorderBrush="#2A2F3B" Cursor="Hand"/>
          <Button Name="OpenBtn" Content="Agent Room 열기" MinWidth="148" Height="34" Padding="14,0" IsDefault="True"
                  Background="#7C9CFF" Foreground="#0F1117" FontWeight="SemiBold" BorderBrush="#7C9CFF" Cursor="Hand"/>
        </StackPanel>
      </DockPanel>
    </StackPanel>
  </Border>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$window = [Windows.Markup.XamlReader]::Load($reader)
$ui = @{}
foreach ($name in 'VersionText','HubBadge','ProjectBox','BrowseBtn','AutoOpenCheck','AutoStartCheck','EnvSummary','StatusText','CancelBtn','OpenBtn') {
    $ui[$name] = $window.FindName($name)
    if (-not $ui[$name]) { throw "Missing launcher control: $name" }
}

if ($lastProject) { $ui.ProjectBox.Text = $lastProject }
$ui.OpenBtn.IsEnabled = $true
if ($Check) {
    'Launcher window loaded'
    if (-not $lastProject -and $ui.OpenBtn.IsEnabled -and -not $ui.ProjectBox.Text) {
        'First run can open without a project folder'
    }
    return
}

$startupVbs = Join-Path ([Environment]::GetFolderPath('Startup')) 'Agent-Room-Hub.vbs'
$ui.VersionText.Text = "v$expectedVersion"
# The launcher starts the hub only when 열기 is pressed (or automatically with 자동 열기), so say that.
$ui.HubBadge.Text = if (Test-RoomHub) { '● 허브 실행 중 · ' + (Get-HubBase) } else { '○ 허브 꺼짐 · "Agent Room 열기"를 누르면 시작' }
$ui.AutoOpenCheck.IsChecked = [bool]$launcherCfg.autoOpen
$ui.AutoStartCheck.IsChecked = (Test-Path -LiteralPath $startupVbs -PathType Leaf)

$recent = @()
foreach ($p in @($lastProject) + @(Read-JsonFile $recentFile @())) {
    if ($p -and ($p -is [string]) -and $p.Trim() -and -not ($recent | Where-Object { $_.Equals($p.Trim(), [StringComparison]::OrdinalIgnoreCase) })) {
        $recent += $p.Trim()
    }
}
foreach ($item in $recent) { [void]$ui.ProjectBox.Items.Add($item) }


$nodeInfo = Resolve-NodeExe
# Login autostart (F-3, VM test 2026-12-11): the old VBS ran node without a working folder, so at logon it started in
# System32 and the hub never came up. The VBS now sets CurrentDirectory to the app folder; an old file is rewritten here.
function Write-StartupVbs([string]$nodePath) {
    $q = [char]34
    $vbs = 'Set s = CreateObject(' + $q + 'WScript.Shell' + $q + ')' + [Environment]::NewLine +
        's.CurrentDirectory = ' + $q + $PSScriptRoot + $q + [Environment]::NewLine +
        's.Run ' + $q + $q + $q + $nodePath + $q + $q + ' ' + $q + $q + (Join-Path $PSScriptRoot 'hub.cjs') + $q + $q + $q + ', 0, False'
    [IO.File]::WriteAllText($startupVbs, $vbs, [Text.Encoding]::Unicode)
}
if ($nodeInfo -and (Test-Path -LiteralPath $startupVbs -PathType Leaf)) {
    try {
        $oldVbs = [IO.File]::ReadAllText($startupVbs)
        if ($oldVbs -notmatch 'CurrentDirectory' -or $oldVbs.Length -lt 20) { Write-StartupVbs $nodeInfo.Source }
    } catch { }
}
$nodeMajorVer = if ($nodeInfo) { $nodeInfo.Major } else { 0 }
$nodeText = if (-not $nodeInfo) { 'Node.js 없음 (24+ 필요)' } elseif ($nodeMajorVer -lt 24) { "Node.js v$nodeMajorVer (24+ 필요)" } else { "Node.js v$nodeMajorVer ✓" }
$cliBadges = @($nodeText)
$cliCount = 0
$claudeDetected = $false
foreach ($pair in @(@('codex','Codex'), @('claude','Claude'), @('agy','Antigravity'))) {
    $found = Get-Command ($pair[0] + '.exe') -ErrorAction SilentlyContinue
    if (-not $found -and $pair[0] -eq 'claude') {
        $found = (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.local\bin\claude.exe')) -or
                 (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\claude.exe'))
    }
    if (-not $found -and $pair[0] -eq 'agy') { $found = Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe') }
    if (-not $found -and $pair[0] -eq 'codex') {
        $found = (Test-Path -LiteralPath (Join-Path $env:APPDATA 'npm\node_modules\@openai\codex\bin\codex.js')) -or
                 [bool](Get-Command Get-AppxPackage -ErrorAction SilentlyContinue | ForEach-Object { Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue })
    }
    if ($found) { $cliCount++; if ($pair[0] -eq 'claude') { $claudeDetected = $true } }
    $cliBadges += if ($found) { "$($pair[1]) ✓" } else { "$($pair[1]) 미감지" }
}
$gitBashFound = $false
foreach ($gb in @(
    $env:CLAUDE_CODE_GIT_BASH_PATH,
    (Join-Path $env:ProgramFiles 'Git\bin\bash.exe'),
    (Join-Path $env:ProgramFiles 'Git\usr\bin\bash.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Git\bin\bash.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Git\bin\bash.exe')
)) {
    if ($gb -and (Test-Path -LiteralPath $gb -PathType Leaf)) { $gitBashFound = $true; break }
}
$warnings = New-Object System.Collections.Generic.List[string]
$isOneDrive = $PSScriptRoot -match '(?i)\\OneDrive([^\\]*)(\\|$)'
foreach ($od in @($env:OneDrive, $env:OneDriveConsumer, $env:OneDriveCommercial)) {
    if ($od -and $PSScriptRoot.StartsWith($od, [StringComparison]::OrdinalIgnoreCase)) { $isOneDrive = $true }
}
$canWriteRoot = $true
try {
    $probe = Join-Path $PSScriptRoot ('.ar-write-' + [guid]::NewGuid().ToString('N').Substring(0,8) + '.tmp')
    [IO.File]::WriteAllText($probe, 'ok')
    Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
} catch { $canWriteRoot = $false }
if ($isOneDrive) {
    [void]$warnings.Add('⚠ OneDrive 동기화 폴더에서 실행 중입니다. SQLite DB가 잠길 수 있으니 D:\Agent-Room 또는 %LOCALAPPDATA%\Agent-Room으로 옮겨 실행하세요.')
} elseif (-not $canWriteRoot) {
    [void]$warnings.Add('⚠ 현재 폴더에 쓰기 권한이 없습니다. Program Files가 아닌 쓰기 가능한 폴더(예: D:\Agent-Room)로 옮겨 실행하세요.')
}
if ($claudeDetected -and -not $gitBashFound) {
    [void]$warnings.Add('⚠ Git Bash 미감지: Windows에서 Claude Code를 실행하려면 Git for Windows가 필요합니다.')
}
if ($cliCount -eq 0) {
    [void]$warnings.Add('⚠ 설치된 AI CLI가 없습니다. Codex / Claude Code / Antigravity 중 하나 이상 설치·로그인하세요.')
}
$ui.EnvSummary.Text = ($cliBadges -join '   ·   ') + $(if ($warnings.Count -gt 0) { "`n" + ($warnings -join "`n") } else { '' })


$window.Add_DragOver({
    param($s, $e)
    if ($e.Data.GetDataPresent([Windows.DataFormats]::FileDrop)) { $e.Effects = [Windows.DragDropEffects]::Copy }
    else { $e.Effects = [Windows.DragDropEffects]::None }
    $e.Handled = $true
})
$window.Add_Drop({
    param($s, $e)
    if ($e.Data.GetDataPresent([Windows.DataFormats]::FileDrop)) {
        $dropped = @($e.Data.GetData([Windows.DataFormats]::FileDrop)) | Select-Object -First 1
        if ($dropped) {
            $dir = if (Test-Path -LiteralPath $dropped -PathType Container) { $dropped } else { Split-Path -Parent $dropped }
            if ($dir) { $ui.ProjectBox.Text = $dir }
        }
    }
})

$ui.BrowseBtn.Add_Click({
    $cur = $ui.ProjectBox.Text.Trim()
    $initial = if ($cur -and (Test-Path -LiteralPath $cur -PathType Container)) { $cur } else { '' }
    $picked = $null
    try {
        if (-not ('AgentRoomModernFolderPicker' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AgentRoomModernFolderPicker {
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialogRCW {}
    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileOpenDialog {
        [PreserveSig] int Show(IntPtr parent);
        void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex(); void Advise(); void Unadvise();
        void SetOptions(uint fos); void GetOptions(out uint fos);
        void SetDefaultFolder(IShellItem si); void SetFolder(IShellItem si);
        void GetFolder(); void GetCurrentSelection();
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name); void GetFileName();
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
        void SetFileNameLabel(); void GetResult(out IShellItem si);
    }
    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem {
        void BindToHandler(); void GetParent();
        void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    }
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItem item);
    public static string Pick(IntPtr owner, string title, string initial) {
        var dlg = (IFileOpenDialog)new FileOpenDialogRCW();
        dlg.SetOptions(0x20 | 0x40 | 0x800);
        dlg.SetTitle(title);
        dlg.SetOkButtonLabel("이 폴더 선택");
        if (!string.IsNullOrEmpty(initial)) {
            try { IShellItem f; SHCreateItemFromParsingName(initial, IntPtr.Zero, typeof(IShellItem).GUID, out f); dlg.SetFolder(f); } catch { }
        }
        if (dlg.Show(owner) != 0) return null;
        IShellItem result; dlg.GetResult(out result);
        string path; result.GetDisplayName(0x80058000, out path);
        return path;
    }
}
'@
        }
        $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($window)).Handle
        $picked = [AgentRoomModernFolderPicker]::Pick($hwnd, 'Agent Room 작업 폴더 선택', $initial)
    } catch {
        $picker = New-Object Windows.Forms.FolderBrowserDialog
        $picker.Description = 'Agent Room에서 사용할 프로젝트 폴더를 선택하세요.'
        $picker.ShowNewFolderButton = $true
        if ($initial) { $picker.SelectedPath = $initial }
        try {
            if ($picker.ShowDialog() -eq [Windows.Forms.DialogResult]::OK) { $picked = $picker.SelectedPath }
        } finally { $picker.Dispose() }
    }
    if ($picked) {
        $ui.ProjectBox.Text = $picked
        $ui.OpenBtn.IsEnabled = $true
    }
})

$ui.OpenBtn.Add_Click({
    $ui.OpenBtn.IsEnabled = $false
    $ui.StatusText.Foreground = [Windows.Media.BrushConverter]::new().ConvertFromString('#9AA1B0')
    $ui.StatusText.Text = '프로젝트 설정 및 허브 시작 중...'
    $window.Dispatcher.Invoke([Action]{}, [Windows.Threading.DispatcherPriority]::Render)
    try {
        if ($nodeMajorVer -lt 24) {
            Open-WebFallback $nodeMajorVer
            $window.Close()
            return
        }
        Save-LauncherConfig ([bool]$ui.AutoOpenCheck.IsChecked)
        if ($ui.AutoStartCheck.IsChecked) {
            Write-StartupVbs $nodeInfo.Source
        } elseif (Test-Path -LiteralPath $startupVbs) {
            Remove-Item -LiteralPath $startupVbs -Force -ErrorAction SilentlyContinue
        }
        Start-AgentRoom -projectDir $ui.ProjectBox.Text.Trim() -skipSetupIfConfigured $false
        $window.Close()
    } catch {
        $ui.StatusText.Foreground = [Windows.Media.BrushConverter]::new().ConvertFromString('#FFB9AD')
        $ui.StatusText.Text = '설정을 확인해 주세요.'
        [void][Windows.MessageBox]::Show($window, $_.Exception.Message, 'Agent Room', 'OK', 'Warning')
    } finally {
        $ui.OpenBtn.IsEnabled = $true
    }
})

[void]$window.ShowDialog()

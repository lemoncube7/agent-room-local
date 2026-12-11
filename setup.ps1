[CmdletBinding()]
param(
  [string]$Project = (Get-Location).Path,
  [switch]$Apply,
  [switch]$Global,
  [switch]$TrustProject,
  [switch]$SelectProject,
  [switch]$Connect,
  [switch]$DetectOnly,
  [switch]$Test,
  [string]$CodexCli,
  [ValidateSet('mxc')][string]$CodexSandbox,
  [ValidateSet('','window','browser')][string]$OpenMode = ''
)
$ErrorActionPreference = 'Stop'
$projectPath = (Resolve-Path -LiteralPath $Project).Path
if (-not (Test-Path -LiteralPath $projectPath -PathType Container)) { throw 'Project must be a directory.' }
$bridgePath = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'bridge.cjs')).Path
$claudePath = Join-Path $projectPath '.mcp.json'
$codexPath = Join-Path $projectPath '.codex/config.toml'
$utf8 = New-Object Text.UTF8Encoding($false)
try { [Console]::OutputEncoding = $utf8 } catch { }
if ($env:HTTP_PROXY -or $env:HTTPS_PROXY -or $env:http_proxy -or $env:https_proxy) {
  $np = @($env:NO_PROXY, $env:no_proxy) | Where-Object { $_ } | Select-Object -First 1
  if ($np -notmatch '(^|,)127\.0\.0\.1(,|$)') {
    $env:NO_PROXY = if ($np) { "$np,127.0.0.1,localhost" } else { '127.0.0.1,localhost' }
    $env:no_proxy = $env:NO_PROXY
  }
}
$nodeCandidates = New-Object System.Collections.Generic.List[string]
$seenNode = New-Object System.Collections.Generic.HashSet[string]([StringComparer]::OrdinalIgnoreCase)
$addNode = {
  param([string]$p)
  if (-not [string]::IsNullOrWhiteSpace($p) -and (Test-Path -LiteralPath $p -PathType Leaf) -and $seenNode.Add($p)) {
    [void]$nodeCandidates.Add($p)
  }
}
foreach ($cmd in @(Get-Command node.exe -All -ErrorAction SilentlyContinue)) { & $addNode $cmd.Source }
foreach ($dir in ((@([Environment]::GetEnvironmentVariable('Path','Machine'), [Environment]::GetEnvironmentVariable('Path','User')) -join ';') -split ';')) {
  $d = $dir.Trim().Trim('"')
  if ($d) { & $addNode (Join-Path $d 'node.exe') }
}
foreach ($p in @(
  $(if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'nodejs\node.exe' }),
  $(if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe' }),
  $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe' }),
  $(if ($env:NVM_SYMLINK) { Join-Path $env:NVM_SYMLINK 'node.exe' })
)) { & $addNode $p }
$node = $null; $major = 0
foreach ($cand in $nodeCandidates) {
  try {
    $m = [int]((& $cand -p "process.versions.node.split('.')[0]" 2>$null) | Select-Object -First 1)
    if ($m -ge 24) { $node = [pscustomobject]@{ Source = $cand }; $major = $m; break }
    if ($m -gt $major) { $major = $m }
  } catch { }
}
if (-not $node) { throw 'Agent Room requires Node.js 24 or newer.' }

$wantedClaude = [pscustomobject]@{ command='node'; args=@($bridgePath,'claude') }
$argsJson = ConvertTo-Json -InputObject @($bridgePath.Replace('\','/'),'codex') -Compress
$block = "[mcp_servers.agent-room]`ncommand = `"node`"`nargs = $argsJson"
$start = '# Agent Room setup begin'
$end = '# Agent Room setup end'
$managedBlock = "$start`n$block`n$end"

function Save-Config($file,$contents) {
  $folder = Split-Path -Parent $file
  New-Item -ItemType Directory -Force -Path $folder | Out-Null
  if (Test-Path -LiteralPath $file) {
    Copy-Item -LiteralPath $file -Destination ($file+'.agent-room-'+[guid]::NewGuid()+'.bak')
  }
  $temp = Join-Path $folder ('.agent-room-'+[guid]::NewGuid()+'.tmp')
  try {
    [IO.File]::WriteAllText($temp,$contents,$utf8)
    Move-Item -LiteralPath $temp -Destination $file -Force
  } finally { Remove-Item -LiteralPath $temp -ErrorAction SilentlyContinue }
}
function Sync-ClaudeMcp($file,$writeChanges) {
  $cfg = if (Test-Path -LiteralPath $file) {
    Get-Content -LiteralPath $file -Raw -Encoding utf8 | ConvertFrom-Json
  } else { [pscustomobject]@{} }
  if ($cfg -isnot [pscustomobject]) { throw "Expected a JSON object in $file." }
  if (-not $cfg.PSObject.Properties['mcpServers']) {
    $cfg | Add-Member -NotePropertyName mcpServers -NotePropertyValue ([pscustomobject]@{})
  }
  if ($cfg.mcpServers -isnot [pscustomobject]) { throw "Expected an mcpServers object in $file." }
  $existing = $cfg.mcpServers.PSObject.Properties['agent-room']
  if ($existing) {
    $val = $existing.Value
    $isExact = $val.command -ceq 'node' -and (($val.args -join '|') -ceq ($wantedClaude.args -join '|'))
    if ($isExact) { return $true }
    $isOtherBridge = $val.command -eq 'node' -and $val.args -and $val.args.Count -ge 1 -and ($val.args[0] -like '*bridge.cjs')
    if (-not $isOtherBridge) {
      throw "Existing Claude agent-room config differs in $file. Review it before applying setup."
    }
    if ($writeChanges) {
      $cfg.mcpServers.PSObject.Properties.Remove('agent-room')
      $cfg.mcpServers | Add-Member -NotePropertyName 'agent-room' -NotePropertyValue $wantedClaude
      Save-Config $file ($cfg | ConvertTo-Json -Depth 30)
      return $true
    }
    return $false
  }
  if ($writeChanges) {
    $cfg.mcpServers | Add-Member -NotePropertyName 'agent-room' -NotePropertyValue $wantedClaude
    Save-Config $file ($cfg | ConvertTo-Json -Depth 30)
    return $true
  }
  return $false
}
function Sync-CodexMcp($file,$writeChanges,$trustDir=$null) {
  $raw = if (Test-Path -LiteralPath $file) { [IO.File]::ReadAllText($file) } else { '' }
  $norm = $raw -replace "`r`n","`n"
  $hasManaged = $norm.Contains($managedBlock)
  $oldBlockMatch = [regex]::Match($norm, '(?ms)^# Agent Room setup begin\n.*?^# Agent Room setup end\n?')
  $remainder = if ($oldBlockMatch.Success -and -not $hasManaged) { $norm.Remove($oldBlockMatch.Index, $oldBlockMatch.Length) } else { $norm }
  $otherMatch = [regex]::Match($remainder, '(?ms)^[ \t]*\[mcp_servers\.(?:agent-room|"agent-room"|''agent-room'')\s*\][^\n]*(?:\n|$)(?:(?![ \t]*\[(?!mcp_servers\.(?:agent-room|"agent-room"|''agent-room'')\.))[^\n]*(?:\n|$))*')
  $hasOtherAgentRoom = $otherMatch.Success
  $isOtherBridge = $false
  if ($hasOtherAgentRoom -and -not $hasManaged) {
    $sec = $otherMatch.Value
    $isOtherBridge = ($sec -match '(?m)^\s*command\s*=\s*["'']node["'']') -and ($sec -match '(?m)^\s*args\s*=\s*\[[^\]]*bridge\.cjs')
    if (-not $isOtherBridge) {
      throw "Existing Codex agent-room config differs in $file. Review it before applying setup."
    }
    $remainder = $remainder.Remove($otherMatch.Index, $otherMatch.Length)
  }
  $needsTrust = $trustDir -and -not [regex]::IsMatch($norm, ('(?mi)^\s*\[projects\.' + [regex]::Escape("'$trustDir'") + '\s*\]')) -and -not [regex]::IsMatch($norm, ('(?mi)^\s*\[projects\.' + [regex]::Escape('"' + $trustDir.Replace('\','\\') + '"') + '\s*\]'))
  if ((-not $hasManaged -or $needsTrust) -and $writeChanges) {
    $next = if (($oldBlockMatch.Success -or $isOtherBridge) -and -not $hasManaged) { $remainder.TrimEnd() } else { $raw.TrimEnd() }
    if (-not $hasManaged) { $next = if ($next) { $next + "`n`n" + $managedBlock } else { $managedBlock } }
    if ($needsTrust) { $next = if ($next) { $next + "`n`n[projects.'$trustDir']`ntrust_level = `"trusted`"" } else { "[projects.'$trustDir']`ntrust_level = `"trusted`"" } }
    Save-Config $file ($next + "`n")
    return $true
  }
  return $hasManaged
}
$existingClaude = Sync-ClaudeMcp $claudePath $false
$existingCodex = Sync-CodexMcp $codexPath $false
if (($Connect -or $SelectProject) -and -not $Apply) { throw 'Use -Apply with -Connect or -SelectProject.' }
$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$combinedPath = @($machinePath, $userPath, $env:PATH) | Where-Object { $_ }
if ($combinedPath) { $env:PATH = ($combinedPath -join ';') }
function Find-AgentCli($provider) {
    $app = Get-Command "$provider.exe" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($app) { return $app.Source }
    $candidates = if ($provider -eq 'codex') {
        try {
            if (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue) {
                Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.InstallLocation 'app/resources/codex.exe' }
            }
        } catch {}
        if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Microsoft/WinGet/Links/codex.exe' }
        Join-Path $env:APPDATA 'npm/node_modules/@openai/codex/bin/codex.js'
    } elseif ($provider -eq 'agy') {
        if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'agy/bin/agy.exe' }
    } else {
        if ($env:USERPROFILE) { Join-Path $env:USERPROFILE '.local/bin/claude.exe' }
        if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Microsoft/WinGet/Links/claude.exe' }
        if ($env:APPDATA) {
            Join-Path $env:APPDATA 'npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe'
            Join-Path $env:APPDATA 'npm/node_modules/@anthropic-ai/claude-code/cli.js'
        }
        $cmd = Get-Command 'claude.cmd' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cmd) {
            $prefix = Split-Path -Parent $cmd.Source
            Join-Path $prefix 'node_modules/@anthropic-ai/claude-code/bin/claude.exe'
            Join-Path $prefix 'node_modules/@anthropic-ai/claude-code/cli.js'
        }
    }
    $candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
}

if ($Apply) {
  $existingClaude = Sync-ClaudeMcp $claudePath $true
  $existingCodex = Sync-CodexMcp $codexPath $true
}
$cliSettings = @{codex=(Find-AgentCli 'codex');claude=(Find-AgentCli 'claude');agy=(Find-AgentCli 'agy')}
$roomLocal = Join-Path $PSScriptRoot 'local'
$savedCliPath = Join-Path $roomLocal 'cli.json'
$savedCli = $null
if ((-not $CodexCli -or (($Connect -or $SelectProject) -and -not $CodexSandbox)) -and
    (Test-Path -LiteralPath $savedCliPath -PathType Leaf)) {
  try {
    $savedCli = Get-Content -LiteralPath $savedCliPath -Raw -Encoding utf8 | ConvertFrom-Json
    if ($savedCli -isnot [pscustomobject]) { throw 'Expected a JSON object.' }
  } catch {
    $savedCli = $null
    Write-Warning 'Could not read local/cli.json. Using automatically detected CLI paths.'
  }
}
if ($CodexCli) {
  $cliSettings.codex=(Resolve-Path -LiteralPath $CodexCli).Path
  if(-not (Test-Path -LiteralPath $cliSettings.codex -PathType Leaf)){throw 'Codex CLI must be a file.'}
} elseif ($savedCli.codex -is [string] -and $savedCli.codex -and
          (Test-Path -LiteralPath $savedCli.codex -PathType Leaf)) {
  $cliSettings.codex = $savedCli.codex
}
if ($Apply -and $Global) {
  $globalCodexPath = Join-Path $env:USERPROFILE '.codex/config.toml'
  $globalClaudePath = Join-Path $env:USERPROFILE '.claude.json'
  $trustTarget = if ($TrustProject) { $projectPath } else { $null }
  [void](Sync-CodexMcp $globalCodexPath $true $trustTarget)
  [void](Sync-ClaudeMcp $globalClaudePath $true)
  if ($env:APPDATA -and (Test-Path -LiteralPath (Join-Path $env:APPDATA 'Claude') -PathType Container)) {
    [void](Sync-ClaudeMcp (Join-Path $env:APPDATA 'Claude/claude_desktop_config.json') $true)
  }
  if ($cliSettings.agy -and (Test-Path -LiteralPath $cliSettings.agy -PathType Leaf)) {
    & $cliSettings.agy mcp add agent-room $node.Source $bridgePath agy 2>$null | Out-Null
    if ($LASTEXITCODE) { throw 'Failed to register Agent Room MCP in Antigravity (agy).' }
  }
}
if ($Connect -or $SelectProject -or $DetectOnly) {
  if($CodexSandbox){$cliSettings.codexSandbox=$CodexSandbox}
  elseif($savedCli.codexSandbox -eq 'mxc'){$cliSettings.codexSandbox='mxc'}
  $cliJson = ConvertTo-Json -InputObject $cliSettings -Compress
  Save-Config $savedCliPath $cliJson
  if ($Connect -or $SelectProject) {
    [IO.File]::WriteAllText((Join-Path $roomLocal 'project.txt'), $projectPath)
  }
}
function Get-VerifiedHub {
  try {
    $connection = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'local/hub.json') -Raw | ConvertFrom-Json
    if ($connection.url -notmatch '^http://127\.0\.0\.1:\d{1,5}$') { return $false }
    $null = Invoke-RestMethod -Uri ($connection.url+'/tool') -Method Post -Headers @{Authorization='Bearer '+$connection.token} -ContentType 'application/json' -Body '{"action":"list_rooms"}' -TimeoutSec 2
    return $true
  } catch { return $false }
}
function Start-DetachedHub {
  $hubScript = Join-Path $PSScriptRoot 'hub.cjs'
  $inJob = $false
  try {
    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class ArSetupJob { [DllImport("kernel32.dll")] public static extern bool IsProcessInJob(IntPtr h, IntPtr j, out bool r); }' -ErrorAction Stop
    [void][ArSetupJob]::IsProcessInJob([Diagnostics.Process]::GetCurrentProcess().Handle, [IntPtr]::Zero, [ref]$inJob)
  } catch { }
  if ($inJob) {
    $tn = 'AgentRoomSetupHub_' + [guid]::NewGuid().ToString('N').Substring(0,8)
    try {
      $conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
      $act = New-ScheduledTaskAction -Execute $conhost -Argument ('--headless "' + $node.Source + '" "' + $hubScript + '"') -WorkingDirectory $PSScriptRoot
      $set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
      Register-ScheduledTask -TaskName $tn -Action $act -Settings $set -Force | Out-Null
      Start-ScheduledTask -TaskName $tn
      for ($i = 0; $i -lt 40 -and -not (Get-VerifiedHub); $i++) { Start-Sleep -Milliseconds 250 }
      if (Get-VerifiedHub) { return $null }
    } catch { }
    finally { Unregister-ScheduledTask -TaskName $tn -Confirm:$false -ErrorAction SilentlyContinue }
  }
  return (Start-Process -FilePath $node.Source -ArgumentList ('"' + $hubScript + '"') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru)
}
if ($Connect -and -not (Get-VerifiedHub)) {
  $hub = Start-DetachedHub
  for($attempt=0;$attempt -lt 40 -and -not (Get-VerifiedHub);$attempt++){
    if($hub -and $hub.HasExited){break}
    Start-Sleep -Milliseconds 250
  }
  if(-not (Get-VerifiedHub)){throw 'The selected installation did not start its hub. Check whether another Agent Room installation is already running.'}
}
$results = $null
if ($Test) {
  $results=@{}
  foreach ($provider in 'codex','claude','agy') {
    $cliPath=$cliSettings[$provider]
    if(-not $cliPath){$results[$provider]=@{status='not_found'}; continue}
    Push-Location -LiteralPath $projectPath
    $previousErrorAction=$ErrorActionPreference
    try {
      $ErrorActionPreference='Continue'
      $cliFlag=if($provider -eq 'agy'){'--help'}else{'--version'}
      $output = if($cliPath -match '\.(?:js|mjs|cjs)$'){ & $node.Source $cliPath $cliFlag 2>$null }else{ & $cliPath $cliFlag 2>$null }
      $results[$provider]=@{status=if($LASTEXITCODE -eq 0){'verified'}else{'execution_failed'}; version=if($provider -eq 'agy'){$null}else{($output -join ' ').Trim()}}
    } catch { $results[$provider]=@{status='execution_failed'} }
    finally { $ErrorActionPreference=$previousErrorAction; Pop-Location }
  }
  $smokeOutput = & $node.Source (Join-Path $PSScriptRoot 'smoke-test.cjs') 2>&1
  if($LASTEXITCODE){throw ('Agent Room isolated connection test failed: '+($smokeOutput -join ' '))}
  $results['isolated_mcp_test']='passed'
}
$claudeRegistered = $null -ne $existingClaude -or $Apply
$codexRegistered = $existingCodex -or $Apply
$localDir = Join-Path $PSScriptRoot 'local'
$launcherConfigPath = Join-Path $localDir 'launcher.json'
if ($Apply -and $OpenMode) {
  [void][IO.Directory]::CreateDirectory($localDir)
  $launcherObj = @{}
  if (Test-Path -LiteralPath $launcherConfigPath) {
    try {
      $parsed = Get-Content -LiteralPath $launcherConfigPath -Raw | ConvertFrom-Json
      foreach ($p in $parsed.PSObject.Properties) { $launcherObj[$p.Name] = $p.Value }
    } catch { }
  }
  $launcherObj['openMode'] = $OpenMode
  [IO.File]::WriteAllText($launcherConfigPath, ($launcherObj | ConvertTo-Json))
}
$currentOpenMode = 'window'
if (Test-Path -LiteralPath $launcherConfigPath) {
  try {
    $m = (Get-Content -LiteralPath $launcherConfigPath -Raw | ConvertFrom-Json).openMode
    if ($m -eq 'browser') { $currentOpenMode = 'browser' }
  } catch { }
}
$hasExe = Test-Path -LiteralPath (Join-Path $PSScriptRoot 'Agent Room.exe') -PathType Leaf
$hasSdk = Test-Path -LiteralPath (Join-Path $PSScriptRoot 'webview2\Microsoft.Web.WebView2.Core.dll') -PathType Leaf
$hasRuntime = $false
foreach ($wvKey in 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'HKCU:\Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}') {
  try { $pv = (Get-ItemProperty -LiteralPath $wvKey -ErrorAction Stop).pv; if ($pv -and $pv -ne '0.0.0.0') { $hasRuntime = $true; break } } catch { }
}
[pscustomobject]@{
  mode = if($Apply){'applied'}else{'preview'}
  project = $projectPath
  node_major = $major
  claude_config = $claudePath
  codex_config = $codexPath
  claude_registered = [bool]$claudeRegistered
  codex_registered = [bool]$codexRegistered
  cli_paths = $cliSettings
  tests = $results
  connected_hub = if($Connect){Get-VerifiedHub}else{$null}
  native_window = @{
    ready = ($hasExe -and $hasSdk -and $hasRuntime)
    exe = $hasExe
    webview2_sdk = $hasSdk
    webview2_runtime = $hasRuntime
    open_mode = $currentOpenMode
    runtime_install_hint = if(-not $hasRuntime){'winget install --id Microsoft.EdgeWebView2Runtime --exact --accept-source-agreements --accept-package-agreements --silent'}else{$null}
  }
  hub_command = "node `"$(Join-Path $PSScriptRoot 'hub.cjs')`""
  existing_claude_session = 'From the project folder: claude --resume <session-id> --dangerously-load-development-channels server:agent-room'
  existing_codex_session = 'Reopen the original project conversation after MCP reload and check /mcp.'
  pairing = 'Create a room code in Agent Room, paste the generated message into the existing conversation, approve the request.'
} | ConvertTo-Json

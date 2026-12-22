param(
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [Parameter(Mandatory)][string]$Commit,
    [string]$Repository,
    [switch]$PackageOnly,
    [switch]$PreflightOnly   # 시험 전 점검만 하고 끝낸다(빠른 건조 실행)
)
$ErrorActionPreference = 'Stop'
function Check([string]$Step, [object]$Output = $null) {
    if ($LASTEXITCODE) { throw "Stopped at ${Step}: exit code $LASTEXITCODE" }
    if ($null -ne $Output -and (($Output | Out-String) -notmatch '(?im)\b(?:Passed|pass|ok)\b')) {
        throw "Stopped at ${Step}: missing completion pass marker"
    }
}
function RunTest([string]$Step, [string]$Cmd) {
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        # cmd.exe merges stderr into stdout as plain text. PowerShell 5.1 drops native stderr when it has no console (hidden launch),
        # which hid a failing test's assertion message (#143). $LASTEXITCODE is still the test's exit code.
        $out = cmd.exe /d /c "$Cmd 2>&1"
    } finally {
        $ErrorActionPreference = $prevPref
    }
    $out | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.ToString() } else { $_ } }
    Check $Step $out
}

# 이 스크립트는 저장소 안(scripts/)에 있다. 저장소는 기본으로 이 파일의 상위 폴더다.
if (-not $Repository) { $Repository = Split-Path -Parent $PSScriptRoot }
$repo = (Resolve-Path -LiteralPath $Repository).Path
$sha = git -C $repo rev-parse --verify --end-of-options "$Commit^{commit}"
Check 'resolve release commit'
$releaseVersion = git -C $repo show "${sha}:VERSION"
Check 'read committed VERSION'
if ($releaseVersion.Trim() -ne $Version) {
    throw "Commit $sha has VERSION $releaseVersion. Select a commit with VERSION $Version."
}

# 시험을 돌리기 전에(수 초 안에) 버전·변경 기록·태그·로그인 문제를 먼저 잡는다. 예전에는 시험을 10분 돌린 뒤에야 태그 중복 등으로 멈췄다.
$tag = "v$Version"
$changelogLines = @(git -C $repo show "${sha}:CHANGELOG.md")
Check 'read committed CHANGELOG.md'
$topSection = $changelogLines | Where-Object { $_ -match '^##\s+' } | Select-Object -First 1
if (-not $topSection -or $topSection.Trim() -ne "## $tag") {
    throw "CHANGELOG.md in $sha starts with '$topSection', not '## $tag'. Add the $tag section at the top and commit it."
}
git -C $repo rev-parse -q --verify "refs/tags/$tag" 2>$null | Out-Null
if ($LASTEXITCODE -eq 0) { throw "Tag $tag already exists locally. Raise VERSION (and CHANGELOG.md) before releasing." }
$global:LASTEXITCODE = 0
if (-not $PackageOnly) {
    git -C $repo ls-remote --exit-code --tags origin "refs/tags/$tag" 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { throw "Tag $tag already exists on origin. Raise VERSION (and CHANGELOG.md) before releasing." }
    if ($LASTEXITCODE -ne 2) { Write-Warning "Could not check origin tags (exit $LASTEXITCODE); continuing." }
    $global:LASTEXITCODE = 0
    gh api user --jq .login | Out-Null
    Check 'GitHub login (do this before the long tests)'
}

# Compare the payload with the most recent commit that changed the prior app version.
$versionHistory = @(git -C $repo log --first-parent --format=%H $sha -- VERSION)
Check 'read release version history'
foreach ($previous in $versionHistory) {
    $previousVersion = git -C $repo show "${previous}:VERSION"
    Check 'read previous VERSION'
    if ($previousVersion.Trim() -eq $Version) { continue }
    $siteChanges = @(git -C $repo diff --name-only $previous $sha -- remote-site/ ':(exclude)remote-site/*test*' ':(exclude)remote-site/**/*test*')
    Check 'compare remote Site payload'
    if ($siteChanges.Count) {
        $oldSite = git -C $repo show "${previous}:remote-site/release.json"
        Check 'read previous Site metadata'
        $newSite = git -C $repo show "${sha}:remote-site/release.json"
        Check 'read release Site metadata'
        $oldSiteVersion = ($oldSite -join [Environment]::NewLine | ConvertFrom-Json).siteVersion
        $newSiteVersion = ($newSite -join [Environment]::NewLine | ConvertFrom-Json).siteVersion
        if ([version]$newSiteVersion -le [version]$oldSiteVersion) {
            throw "Remote Site payload changed. Increase siteVersion from $oldSiteVersion in remote-site/release.json before packaging."
        }
    }
    break
}

if ($PreflightOnly) { Write-Output "Preflight OK: $tag at $sha"; return }
$stage = Join-Path $env:TEMP ("agent-room-$tag-" + [guid]::NewGuid())
$payload = Join-Path $stage 'Agent-Room'
New-Item -ItemType Directory $stage | Out-Null
New-Item -ItemType Directory $payload | Out-Null
$files = 'hub.cjs', 'supervise-mode.cjs', 'remote-request-security.cjs', 'shared-sync.cjs','shared-route.cjs', 'shared-cutover.cjs','shared-direct.cjs','shared-tls.cjs','shared-tunnel.cjs','shared-cloudflared.cjs','shared-consensus.cjs','shared-replication.cjs','shared-permissions.cjs', 'cloudflare-setup.cjs', 'db.cjs', 'limits.cjs', 'context-clip.cjs', 'updater.cjs', 'bridge.cjs', 'codex-ipc.cjs', 'managed-codex.cjs', 'codex-app-server.cjs', 'cli-versions.cjs', 'index.html', 'setup.ps1', 'start.ps1', 'update.ps1', 'launcher.cs', 'build-exe.ps1', 'Agent Room.exe', 'agent-room.ico', 'webview2/Microsoft.Web.WebView2.Core.dll', 'webview2/Microsoft.Web.WebView2.WinForms.dll', 'webview2/WebView2Loader.dll', 'webview2/LICENSE-WebView2.txt', 'Start Agent Room.cmd', 'README.md', 'LICENSE', 'SECURITY.md','FEATURES.md', 'ARCHITECTURE.md', 'AGENTS.md', 'CLAUDE.md', 'CHANGELOG.md', 'VERSION', 'smoke-test.cjs', 'flow-regression-test.cjs', 'setup-check.cjs', 'setup-check-test.cjs', 'native-chat.ps1', 'remote-sync.cjs', 'REMOTE-SETUP.md', 'HANDOFF.md', 'bind-desktop.cjs', 'handoff.cjs', 'work-insights.cjs', 'meeting-scope.cjs', 'node-mesh.cjs', 'MULTI-NODE-DESIGN.md', 'remote-site/handler.mjs', 'remote-site/shared-room.mjs', 'remote-site/shared-witness.mjs', 'remote-site/page.jsx', 'remote-site/page.html', 'remote-site/pwa.mjs', 'remote-site/icons.mjs', 'remote-site/route.js', 'remote-site/schema.sql', 'remote-site/release.json', 'remote-site/0001_multiple_rooms.sql', 'remote-site/0002_remote_state.sql', 'remote-site/0003_remote_command_id.sql', 'remote-site/0004_multi_node.sql', 'remote-site/0005_web_push.sql', 'remote-site/0006_remote_source.sql', 'remote-site/0007_web_push_payload.sql', 'remote-site/smoke-test.mjs', 'remote-site/cloudflare/worker.mjs', 'remote-site/cloudflare/push.mjs', 'remote-site/cloudflare/push-payload.mjs', 'remote-site/cloudflare/wrangler.toml.example', 'remote-site/cloudflare/deploy.ps1', 'remote-site/cloudflare/README.md'
$files += 'shared-direct-test.cjs'
$files += 'shared-pull-ack-test.cjs'
$files += 'job-flow-test.cjs'
$files += 'context-clip-test.cjs'
$files += 'quota-return-test.cjs'
$files += 'agent-host-test.cjs'
$files += 'work-unit-test.cjs'
$files += 'room-mcp-test.cjs'
$files += 'live-steer-test.cjs'
$files += 'doc-sync-test.cjs'
$files += 'naming-test.cjs'
$files += 'shared-tunnel-borrow-test.cjs'
$files += 'claude-fork-test.cjs'
$files += 'direct-tunnel-keep-test.cjs'
$files += 'hub-resilience-test.cjs'
$files += 'interim-context-test.cjs'
$files += 'paused-requeue-test.cjs'
$files += 'supervise-mode-test.cjs'
$files += 'collab-recent-context-e2e-test.cjs'
$files += 'claude-open-cli-busy-test.cjs'
$files += 'quota-display-test.cjs'
$files += 'quota-ui-test.cjs'
$files += 'state-size-test.cjs'
$files += 'judge-ephemeral-test.cjs'
$files += 'shared-delete-test.cjs'
$files += 'cross-review-test.cjs'
$files += 'broadcast-status-test.cjs'
$files += 'window-hide-test.cjs'
$files += 'review-question-test.cjs'
$files += 'state-context-test.cjs'
$files += 'temp-cleanup.cjs'
$files += 'plain-words-test.cjs'
$files += 'usage-metrics-test.cjs'
$files += 'cascade-strategy-test.cjs'
$files += 'shared-sync-test.cjs'
$files += 'insights-and-recovery-test.cjs'
$files += 'model-stats-test.cjs'
$files += 'meeting-participants-test.cjs'
$files += 'unit-resume-test.cjs'
$files += 'update-report-test.cjs'
$files += 'sleep-resume-test.cjs'
$files += 'cli-failure-retry-test.cjs'
$files += 'remote-devices-test.cjs'
$files += 'effort-control-test.cjs'
$files += 'session-rotate-test.cjs'
$files += 'question-compose-test.cjs'
$files += 'important-notice-test.cjs'
$files += 'role-separation-test.cjs'
$files += 'work-integrity-test.cjs'
$files += 'git-guard.cjs'
$files += 'usage-budget.cjs'
$files += 'usage-budget-test.cjs'
$files += 'git-guard-test.cjs'
$files += 'context-efficiency-test.cjs'
$files += 'assignment-recheck-test.cjs'
$files += 'followup-limit-test.cjs'
$files += 'answer-visibility-test.cjs'
$files += 'message-search-test.cjs'
$files += 'background-job-wait-test.cjs'
$files += 'project-horizon-arch-test.cjs'
$files += 'usage-instrumentation-test.cjs'
$files += 'verify-cache.cjs'
$files += 'verify-cache-test.cjs'
$files += 'prompt-optimization-test.cjs'
$files += 'project-ledger.cjs'
$files += 'project-ledger-test.cjs'
$files += 'status-board.cjs'
$files += 'status-board-test.cjs'
$files += 'wake-agent.cjs'
$files += 'wake-agent-test.cjs'
$files += 'test-runner.cjs'
$files += 'user-label-test.cjs'
$files += 'compact-session-test.cjs'
$files += 'handoff-packet.cjs'
$files += 'handoff-packet-test.cjs'
$files += 'addressing.cjs'
$files += 'addressing-test.cjs'
$files += 'continuation-test.cjs'
$files += 'codex-interim-stream-test.cjs'
$sourceArchive = Join-Path $stage 'source.tar'
$files += @(git -C $repo ls-tree -r --name-only $sha -- docs/architecture)
$files += 'docs/improvement-map.md'
$files += @(git -C $repo ls-tree -r --name-only $sha -- docs/1.1)
$files += 'docs/stabilization-1.0.md'
Check 'list architecture documentation'
git -C $repo archive --format=tar --output=$sourceArchive $sha -- $files
Check 'archive committed files'
tar.exe -xf $sourceArchive -C $payload
Check 'extract committed files'
Remove-Item -LiteralPath $sourceArchive

Push-Location -LiteralPath $payload
try {
    foreach ($file in $files) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing package file: $file" }
        if ($file.EndsWith('.cjs')) { node --check $file; Check "syntax check $file" }
    }
    node doc-sync-test.cjs
    Check 'doc sync test'
    node naming-test.cjs
    Check 'screen naming (glossary) test'
    # 시험은 test-runner.cjs가 4개씩 동시에 돌린다(전부 임시 폴더·임의 포트라 서로 독립). 실패한 시험은 혼자 한 번 더 돌려 부하 탓인지 가린다.
    # 부하에 민감한 시험은 --serial로 따로 하나씩 돌린다. 새 시험은 아래 $releaseTests에 더하고 $files에도 넣는다.
    $releaseTests = @(
        # 오래 걸리는 시험을 앞에 둔다(시범 실행 기준 145·130·101·58·47·47초). 끝에 혼자 도는 꼬리 시간을 줄인다.
        'job-flow-test.cjs',
        'handoff-packet-test.cjs',
        'quota-return-test.cjs',
        'smoke-test.cjs',
        'flow-regression-test.cjs',
        'agent-host-test.cjs',
        'work-unit-test.cjs',
        'context-clip-test.cjs',
        'room-mcp-test.cjs',
        'live-steer-test.cjs',
        'setup-check-test.cjs',
        'shared-pull-ack-test.cjs',
        'shared-direct-test.cjs',
        'shared-tunnel-borrow-test.cjs',
        'claude-fork-test.cjs',
        'direct-tunnel-keep-test.cjs',
        'hub-resilience-test.cjs',
        'interim-context-test.cjs',
        'paused-requeue-test.cjs',
        'quota-display-test.cjs',
        'quota-ui-test.cjs',
        'state-size-test.cjs',
        'judge-ephemeral-test.cjs',
        'shared-delete-test.cjs',
        'cross-review-test.cjs',
        'broadcast-status-test.cjs',
        'window-hide-test.cjs',
        'review-question-test.cjs',
        'state-context-test.cjs',
        'plain-words-test.cjs',
        'usage-metrics-test.cjs',
        'cascade-strategy-test.cjs',
        'claude-open-cli-busy-test.cjs',
        'collab-recent-context-e2e-test.cjs',
        'supervise-mode-test.cjs',
        'shared-sync-test.cjs',
        'model-stats-test.cjs',
        'update-report-test.cjs',
        'sleep-resume-test.cjs',
        'cli-failure-retry-test.cjs',
        'unit-resume-test.cjs',
        'meeting-participants-test.cjs',
        'insights-and-recovery-test.cjs',
        'remote-devices-test.cjs',
        'effort-control-test.cjs',
        'session-rotate-test.cjs',
        'question-compose-test.cjs',
        'important-notice-test.cjs',
        'role-separation-test.cjs',
        'work-integrity-test.cjs',
        'git-guard-test.cjs',
        'project-horizon-arch-test.cjs',
        'usage-instrumentation-test.cjs',
        'verify-cache-test.cjs',
        'prompt-optimization-test.cjs',
        'usage-budget-test.cjs',
        'context-efficiency-test.cjs',
        'assignment-recheck-test.cjs',
        'followup-limit-test.cjs',
        'answer-visibility-test.cjs',
        'message-search-test.cjs',
        'background-job-wait-test.cjs',
        'project-ledger-test.cjs',
        'status-board-test.cjs',
        'wake-agent-test.cjs',
        'user-label-test.cjs',
        'compact-session-test.cjs',
        'addressing-test.cjs',
        'continuation-test.cjs',
        'codex-interim-stream-test.cjs'
    )
    $markerTests = 'role-separation-test.cjs,work-integrity-test.cjs,git-guard-test.cjs,project-horizon-arch-test.cjs,usage-instrumentation-test.cjs,verify-cache-test.cjs,prompt-optimization-test.cjs,usage-budget-test.cjs,context-efficiency-test.cjs,assignment-recheck-test.cjs,followup-limit-test.cjs,background-job-wait-test.cjs,project-ledger-test.cjs,status-board-test.cjs,wake-agent-test.cjs'
    RunTest 'release tests (parallel)' "node test-runner.cjs --jobs 4 --serial session-rotate-test.cjs,role-separation-test.cjs --marker $markerTests $($releaseTests -join ' ')"
    foreach ($script in 'setup.ps1','start.ps1','update.ps1','build-exe.ps1') {
        $tokens = $null
        $parseErrors = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path -LiteralPath $script).Path,[ref]$tokens,[ref]$parseErrors)
        if ($parseErrors) { throw ($parseErrors | Out-String) }
    }
} finally {
    Pop-Location
}

$remoteTests = Join-Path $stage 'remote-validation'
New-Item -ItemType Directory $remoteTests | Out-Null
$remoteArchive = Join-Path $stage 'remote-tests.tar'
git -C $repo archive --format=tar --output=$remoteArchive $sha -- remote-site remote-sync.cjs hub.cjs
Check 'archive remote test files'
tar.exe -xf $remoteArchive -C $remoteTests
Check 'extract remote test files'
node (Join-Path $remoteTests 'remote-site/smoke-test.mjs')
Check 'remote integration test'

$appDir = Join-Path $payload 'app'
New-Item -ItemType Directory $appDir | Out-Null
Get-ChildItem -LiteralPath $payload -Force | Where-Object { $_.Name -notin @('Agent Room.exe', 'app') } | ForEach-Object {
    Move-Item -LiteralPath $_.FullName -Destination (Join-Path $appDir $_.Name)
}

$zipName = "Agent-Room-$tag-Windows.zip"
$zip = Join-Path $stage $zipName
Compress-Archive -LiteralPath $payload -DestinationPath $zip
$zipHash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
$sumsFile = Join-Path $stage 'SHA256SUMS.txt'
[IO.File]::WriteAllText($sumsFile, "$zipHash  $zipName`n", (New-Object Text.UTF8Encoding($false)))
Write-Output "Package: $zip ($sha)"
Write-Output "SHA256:  $zipHash  $zipName"
if ($PackageOnly) { return }

Push-Location -LiteralPath $repo
try {
    gh api user --jq .login
    Check 'GitHub login'
    # A normal push rejects branches with new remote commits.
    git push --atomic origin "${sha}:refs/heads/main" "${sha}:refs/tags/$tag"
    Check 'push release commit and tag'
    $changelog = Join-Path $appDir 'CHANGELOG.md'
    $releaseNotes = $null
    if (Test-Path -LiteralPath $changelog) {
        $rawLog = Get-Content -LiteralPath $changelog -Raw -Encoding utf8
        if ($rawLog -match "(?ms)^##\s+$([regex]::Escape($tag))\r?\n(.*?)(?=^##\s+|\z)") { $releaseNotes = $Matches[1].Trim() }
    }
    if ($releaseNotes) {
        $notesFile = Join-Path $stage 'release-notes.md'
        [IO.File]::WriteAllText($notesFile, $releaseNotes, (New-Object Text.UTF8Encoding($false)))
        gh release create $tag $zip $sumsFile --verify-tag --title $tag --notes-file $notesFile
    } else {
        gh release create $tag $zip $sumsFile --verify-tag --title $tag --generate-notes
    }
    Check 'GitHub release'
    gh release view $tag --json tagName,assets --jq '.tagName, .assets[].name'
    Check 'verify release'
    Write-Output "JOB_DONE: $tag"
} catch {
    Write-Output "JOB_FAILED: $($_.Exception.Message)"
    throw
} finally {
    Pop-Location
}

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
$files += 'background-job-wait-test.cjs'
$sourceArchive = Join-Path $stage 'source.tar'
$files += @(git -C $repo ls-tree -r --name-only $sha -- docs/architecture)
$files += 'docs/improvement-map.md'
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
    node smoke-test.cjs
    Check 'integration test'
    node flow-regression-test.cjs
    Check 'flow regression test'
    node job-flow-test.cjs
    Check 'collaborative job flow regression test'
    node context-clip-test.cjs
    Check 'room context clipping test'
    node quota-return-test.cjs
    Check 'quota return briefing test'
    node agent-host-test.cjs
    Check 'resident agent host test'
    node work-unit-test.cjs
    Check 'work unit checklist test'
    node room-mcp-test.cjs
    Check 'room MCP tools test'
    node live-steer-test.cjs
    Check 'live message steering test'
    node setup-check-test.cjs
    Check 'setup-check (first-run tester) test'
    node shared-pull-ack-test.cjs
    Check 'shared room cross-network pull-ack test'
    node shared-direct-test.cjs
    Check 'shared direct connection regression test'
    node shared-tunnel-borrow-test.cjs
    Check 'shared room tunnel through the hub remote tunnel'
    node claude-fork-test.cjs
    Check 'Claude session open in a window is forked'
    node direct-tunnel-keep-test.cjs
    Check 'direct tunnel kept across update restart'
    node hub-resilience-test.cjs
    Check 'hub survives sleep, busy port and leftover tunnel'
    node interim-context-test.cjs
    Check 'finished interim lines leave agent context'
    node paused-requeue-test.cjs
    Check 'messages sent while paused are handled on resume'
    node quota-display-test.cjs
    Check 'quota display and shared-limit dispatch'
    node quota-ui-test.cjs
    Check 'quota wait is not shown as an error'
    node state-size-test.cjs
    Check 'state sends only recent finished task cards'
    node judge-ephemeral-test.cjs
    Check 'judge runs are not saved to session lists'
    node shared-delete-test.cjs
    Check 'shared room deletes while its sync hangs'
    node cross-review-test.cjs
    Check 'coding units are cross reviewed by another model family'
    node broadcast-status-test.cjs
    Check 'broadcast rooms tell every agent to answer'
    node window-hide-test.cjs
    Check 'child processes never flash a console window'
    node review-question-test.cjs
    Check 'twice-rejected review asks the user on a card'
    node state-context-test.cjs
    Check 'room screen state skips context-only deliveries'
    node plain-words-test.cjs
    Check 'plain words option swaps screen terms'
    node usage-metrics-test.cjs
    Check 'token usage and strategy metrics'
    node cascade-strategy-test.cjs
    Check 'quota-aware cascade escalation'
    node claude-open-cli-busy-test.cjs
    Check 'busy Claude session cannot be opened'
    node collab-recent-context-e2e-test.cjs
    Check 'recent context and collaborative job completion'
    node supervise-mode-test.cjs
    Check 'supervised room structure'
    node shared-sync-test.cjs
    Check 'shared sync outbox quarantine test'
    node model-stats-test.cjs
    Check 'model stats use the model each turn ran on'
    node update-report-test.cjs
    Check 'post-update self check reports one line'
    node sleep-resume-test.cjs
    Check 'quota cooldown survives sleep and clock jumps'
    node cli-failure-retry-test.cjs
    Check 'CLI failures retried or reported'
    node unit-resume-test.cjs
    Check 'stalled work units resume once their room is quiet'
    node meeting-participants-test.cjs
    Check 'family-scoped meetings include every named family'
    node insights-and-recovery-test.cjs
    Check 'insights and recovery test'
    node remote-devices-test.cjs
    Check 'remote devices list and revoke'
    node effort-control-test.cjs
    Check 'autonomous effort bounds and auto-revert'
    node session-rotate-test.cjs
    Check 'session rotation, self-handoff, and rollback'
    node question-compose-test.cjs
    Check 'question collapse, chat-box reply, and periodic update reminder'
    node important-notice-test.cjs
    Check 'important notices MCP, tag guards, restart persistence, and remote scope'
    RunTest 'exec_supervisor vs decision_lead separation and delegate/call_agent rules' 'node role-separation-test.cjs'
    RunTest 'work unit closing, alternate stall diagnosis, and impact-based cross-review' 'node work-integrity-test.cjs'
    RunTest 'parallel edit conflict warning and git commit scope guard' 'node git-guard-test.cjs'
    RunTest 'project horizon, unified arch path, and finished decision filtering' 'node project-horizon-arch-test.cjs'
    RunTest 'token cache creation, uncached input, tool contribution, and measured/uncollected instrumentation' 'node usage-instrumentation-test.cjs'
    RunTest 'verification reuse cache and compact handoff summary' 'node verify-cache-test.cjs'
    RunTest 'prompt dedup, log summarization, full re-read pointers, and tool diagnostics' 'node prompt-optimization-test.cjs'
    RunTest 'quota pacing, reset-imminent boost, weekly guard, and usage budget settings' 'node usage-budget-test.cjs'
    RunTest 'simple-query context, model interventions, limits and recommendations' 'node context-efficiency-test.cjs'
    RunTest 'unanswered assignment is re-assigned once' 'node assignment-recheck-test.cjs'
    RunTest 'follow-up and pair ping-pong limits suppress contradictory notices' 'node followup-limit-test.cjs'
    RunTest 'background job wait: alive job is progress not stalled, end wakes once, dead job is stalled, WAIT:JOB parsed' 'node background-job-wait-test.cjs'
    RunTest 'plan ledger links commits, requests and versions per plan' 'node project-ledger-test.cjs'
    RunTest 'status board: per-request lines, filters, user-chosen cleanup, remote limits' 'node status-board-test.cjs'
    RunTest 'paused agent wake, user lock, auto re-pause, and reviewer fallback' 'node wake-agent-test.cjs'
    RunTest 'background job wait: alive job is progress not stalled, end wakes once, dead job is stalled, WAIT:JOB parsed' 'node background-job-wait-test.cjs'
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

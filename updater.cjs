'use strict';
const path = require('node:path');
const fs = require('node:fs');
const utf8 = new TextDecoder('utf-8', {fatal: true});
const windowsKorean = new TextDecoder('euc-kr');

function readUpdateLog(file) {
  let bytes;
  try { bytes = fs.readFileSync(file); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  const lines = [];
  let start = 0;
  for (let end = 0; end <= bytes.length; end++) {
    if (end < bytes.length && bytes[end] !== 10) continue;
    const line = bytes.subarray(start, end);
    start = end + 1;
    try { lines.push(utf8.decode(line)); }
    catch { lines.push(windowsKorean.decode(line)); }
  }
  return lines.join('\n');
}

function readUpdateStatus(file, version, pending, target) {
  const at = fs.statSync(file, {throwIfNoEntry: false})?.mtimeMs;
  const lines = readUpdateLog(file).trim().split(/\r?\n/);
  const detail = lines.at(-1) || '';
  const failure = lines.findLast(line => /^(?:업데이트 실패|Update failed)/i.test(line));
  const completed = detail.match(/^Agent Room (v\d+\.\d+\.\d+) 실행 중입니다\.$/);
  if (failure) return {phase:'failed', detail, error:failure, at, target};
  if (completed?.[1] === 'v' + version) return {phase:'done', detail, at, target:completed[1]};
  if (pending || (at && Date.now() - at < 60000 && detail === '업데이트된 Agent Room 허브를 시작하고 확인하는 중...')) {
    return {phase:'running', detail, at, target};
  }
  return {detail};
}

function updaterLaunchCommand(rootDir, updateLog, powershell, tag) {
  const quote = value => "'" + String(value).replace(/'/g, "''") + "'";
  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', '"' + path.join(rootDir, 'update.ps1') + '"',
    '-Tag', tag,
    '-HubId', process.pid,
    '-NodePath', '"' + process.execPath + '"'
  ].join(' ');
  const cmdExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const conhostExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe');
  const conhostArgs = '--headless "' + cmdExe + '" /d /c ""' + powershell + '" ' + args + ' > "' + updateLog + '" 2> "' + updateLog + '.err""';
  return [
    '$inJob = $false;',
    'try {',
    "  Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class ArJob { [DllImport(\"kernel32.dll\")] public static extern bool IsProcessInJob(IntPtr h, IntPtr j, out bool r); }' -ErrorAction Stop;",
    '  [void][ArJob]::IsProcessInJob([Diagnostics.Process]::GetCurrentProcess().Handle, [IntPtr]::Zero, [ref]$inJob);',
    '} catch { }',
    'if ($inJob) {',
    '  try {',
    "    $tn = 'AgentRoomUpdater_' + [guid]::NewGuid().ToString('N').Substring(0,8);",
    '    $act = New-ScheduledTaskAction -Execute ' + quote(conhostExe) + ' -Argument ' + quote(conhostArgs) + ' -WorkingDirectory ' + quote(rootDir) + ';',
    '    $set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries;',
    '    Register-ScheduledTask -TaskName $tn -Action $act -Settings $set -Force | Out-Null;',
    '    Start-ScheduledTask -TaskName $tn;',
    // 예전에는 0.3초 뒤 바로 작업을 지웠다. 작업이 아직 시작되기 전에 지워지면 업데이트가 아예 실행되지 않아
    // "30초 안에 업데이트 프로그램이 시작되지 않았어요"로 끝났다(v1.0.72 업데이트에서 실제로 발생). 실행됐음을 확인한 뒤에 지운다.
    // 267011(SCHED_S_TASK_HAS_NOT_RUN)이 아니면 한 번이라도 실행된 것이다. 최대 15초 기다린다.
    '    for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Milliseconds 250; $st = (Get-ScheduledTask -TaskName $tn -ErrorAction SilentlyContinue).State; $lr = (Get-ScheduledTaskInfo -TaskName $tn -ErrorAction SilentlyContinue).LastTaskResult; if ($st -eq \'Running\' -or ($lr -ne $null -and $lr -ne 267011)) { break } }',
    '    Unregister-ScheduledTask -TaskName $tn -Confirm:$false -ErrorAction SilentlyContinue;',
    '    exit 0;',
    '  } catch { }',
    '}',
    'Start-Process -FilePath ' + quote(powershell) +
      ' -WindowStyle Hidden -RedirectStandardOutput ' + quote(updateLog) +
      ' -RedirectStandardError ' + quote(updateLog + '.err') +
      ' -ArgumentList ' + quote(args)
  ].join(' ');
}

async function checkUpdate(version) {
  const response = await fetch('https://api.github.com/repos/lemoncube7/agent-room-local/releases?per_page=20', {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Agent-Room' },
    signal: AbortSignal.timeout(8000)
  });
  const newer = (a, b) => {
    const x = a.split('.').map(Number), y = b.split('.').map(Number);
    const diff = x.findIndex((n, i) => n !== y[i]);
    return diff >= 0 && x[diff] > y[diff];
  };
  if (!response.ok) {
    const page = await fetch('https://github.com/lemoncube7/agent-room-local/releases/latest', {
      redirect: 'manual',
      headers: { 'User-Agent': 'Agent-Room' },
      signal: AbortSignal.timeout(8000)
    }).catch(() => null);
    const latestTag = page?.headers.get('location')?.match(/\/releases\/tag\/(v\d+\.\d+\.\d+)$/)?.[1];
    if (!latestTag) throw Error('GitHub에서 업데이트를 확인하지 못했어요 (' + response.status + '). 잠시 후 다시 시도해 주세요.');
    const hasUpdate = newer(latestTag.slice(1), version);
    return {
      version,
      available: hasUpdate,
      latest: latestTag,
      download: hasUpdate ? 'https://github.com/lemoncube7/agent-room-local/releases/download/' + latestTag + '/Agent-Room-' + latestTag + '-Windows.zip' : null
    };
  }
  const releases = (await response.json()).filter(item => !item.draft && /^v\d+\.\d+\.\d+$/.test(item.tag_name));
  const completeReleases = releases.filter(item => Array.isArray(item.assets) &&
    item.assets.some(asset => asset.name === 'Agent-Room-' + item.tag_name + '-Windows.zip') &&
    item.assets.some(asset => asset.name === 'SHA256SUMS.txt'));
  const latest = completeReleases.reduce((best, item) => !best || newer(item.tag_name.slice(1), best.tag_name.slice(1)) ? item : best, null);
  const available = Boolean(latest && newer(latest.tag_name.slice(1), version));
  const tag = latest?.tag_name;
  const zip = latest?.assets.find(asset => asset.name === 'Agent-Room-' + tag + '-Windows.zip');
  return {
    version,
    available,
    latest: tag,
    download: available && zip ? 'https://github.com/lemoncube7/agent-room-local/releases/download/' + tag + '/' + zip.name : null
  };
}

async function checkSiteUpdate(tag, current, relayVersion) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag || '')) return null;
  const source = 'https://raw.githubusercontent.com/lemoncube7/agent-room-local/' + tag + '/remote-site/release.json';
  const response = await fetch(source, {signal: AbortSignal.timeout(5000)});
  if (response.status === 404) return null;
  if (!response.ok) throw Error('원격 Site 배포 정보를 가져오지 못했어요.');
  const {siteVersion,minimumRelayVersion} = await response.json();
  const valid = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);
  if (!valid(siteVersion) || !valid(minimumRelayVersion)) throw Error('원격 Site 버전 정보가 올바르지 않아요.');
  const compare = (a,b) => a.split('.').map((value,index)=>Number(value)-Number(b.split('.')[index])).find(Boolean)||0;
  return {current, latest:siteVersion, available:valid(current)&&compare(siteVersion,current)>0,
    compatible:compare(relayVersion,minimumRelayVersion)>=0, minimumRelayVersion,
    instructions:'https://github.com/lemoncube7/agent-room-local/blob/'+tag+'/REMOTE-SETUP.md#기존-site-업데이트'};
}

module.exports = { updaterLaunchCommand, checkUpdate, readUpdateLog, readUpdateStatus, checkSiteUpdate };

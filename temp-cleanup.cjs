'use strict';
// Removes a test temp folder (#130). The hub's bridge hosts (`bridge.cjs host ...`) can outlive the test's hub and keep
// files inside the folder open, so a plain rmSync fails silently and the folder is left behind. On Windows we first end
// the processes whose command line names this folder (only test processes use these random temp paths), then retry.
const fs=require('node:fs');
const {execFileSync}=require('node:child_process');

function endProcessesUsing(root){
  if(process.platform!=='win32')return;
  // Only node.exe processes (the hub's bridge hosts), never this process: a shell or node command that merely
  // names the folder on its command line must not be ended.
  const needle=String(root).replace(/'/g,"''");
  const script="Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.ProcessId -ne "+process.pid+" -and $_.CommandLine -and $_.CommandLine.Contains('"+needle+"') } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }";
  try{execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,stdio:'ignore',timeout:20000});}catch{}
}

function removeTempRoot(root){
  if(!root||!fs.existsSync(root))return true;
  endProcessesUsing(root);
  for(let attempt=0;attempt<10;attempt++){
    try{fs.rmSync(root,{recursive:true,force:true});return true;}
    catch(error){
      if(attempt===9)return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,200);
    }
  }
  return false;
}

module.exports={removeTempRoot};

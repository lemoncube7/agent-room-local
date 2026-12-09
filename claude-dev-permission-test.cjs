'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const managed=fs.readFileSync(require('node:path').join(__dirname,'managed-codex.cjs'),'utf8');
const bridge=fs.readFileSync(require('node:path').join(__dirname,'bridge.cjs'),'utf8');
const allowed=vm.runInNewContext(managed.slice(managed.indexOf('const devCommands='),managed.indexOf('function mergeLiveReplies'))+';devAllowedTools');
for(const shell of ['Bash','PowerShell'])for(const cmd of ['node','npm','pytest','cargo test','cargo build','go test','go build','dotnet test','dotnet build'])assert(!allowed.includes(`${shell}(${cmd}:*)`));
const read=bridge.slice(bridge.indexOf('function isSafeRead('),bridge.indexOf('function splitCommand('));
const safe=bridge.slice(bridge.indexOf('const safeDevCommands='),bridge.indexOf('function approvalRule('));
const check=vm.runInNewContext(read+safe+';isSafeDevCommand');
// v1.0.92: DEV 모드는 프로젝트 안의 실행·시험·편집을 자동 허용하고(최근 3일 승인 174건이 전부 허용이었다), 되돌리기 어렵거나 바깥으로 나가는 명령만 묻는다.
for(const command of ['npm test','node --check hub.cjs','echo ok; node smoke-test.cjs','git add hub.cjs && git commit -m x'])assert.equal(check('Bash',{command}),true,command);
for(const command of ['git push origin main','gh release create v1','powershell -File release.ps1','Remove-Item -Recurse ../other','curl https://example.com','git reset --hard','node -e "x" > out.txt'])assert.equal(check('Bash',{command}),false,command);
assert.equal(check('Bash',{command:'git -C . status'}),true);
assert.equal(check('Bash',{command:'git status'}),true);
assert.equal(check('Bash',{command:'ls -la'}),true);
assert.equal(check('Bash',{command:'node --check hub.cjs'}),true);
assert.equal(check('PowerShell',{command:'Get-ChildItem .'}),true);
assert.equal(check('Read',{}),true);
console.log('Passed: Claude dev node/npm approval and bridge checks.');

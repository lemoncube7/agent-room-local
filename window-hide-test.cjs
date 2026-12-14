'use strict';
// Every child process must be started with windowsHide (user seq 7540: terminals kept flashing). The hub runs without a
// console, so a console program it (or a test's mock CLI inside it) starts without windowsHide gets its own window.
const fs=require('node:fs');
const path=require('node:path');
const files=fs.readdirSync(__dirname).filter(f=>/\.(cjs|mjs)$/.test(f)).concat(['remote-site'].flatMap(d=>{try{return fs.readdirSync(path.join(__dirname,d)).filter(f=>/\.(cjs|mjs)$/.test(f)).map(f=>path.join(d,f));}catch{return [];}}));
const bad=[];
for(const f of files){
  const s=fs.readFileSync(path.join(__dirname,f),'utf8');
  const re=/\b(spawn|spawnSync|execFile|execFileSync|execSync|fork)\(/g;let m;
  while((m=re.exec(s))){
    // Walk to the matching ")" while skipping quoted strings and template literals.
    let depth=0,i=m.index+m[0].length-1,quote=null;
    for(;i<s.length;i++){
      const c=s[i];
      if(quote){if(c==='\\'){i++;continue;}if(c===quote)quote=null;continue;}
      if(c==='"'||c==="'"||c==='`'){quote=c;continue;}
      if(c==='(')depth++;else if(c===')'&&!--depth)break;
    }
    const call=s.slice(m.index,i+1);
    if(/^function\b/.test(s.slice(Math.max(0,m.index-9),m.index).trim()))continue;
    if(!/windowsHide/.test(call))bad.push(f+':'+s.slice(0,m.index).split('\n').length+'  '+call.replace(/\s+/g,' ').slice(0,120));
  }
}
if(bad.length){console.error('Child processes without windowsHide (they flash a console window):\n'+bad.join('\n'));process.exit(1);}
console.log('Passed: every spawn/execFile/fork in '+files.length+' files sets windowsHide.');

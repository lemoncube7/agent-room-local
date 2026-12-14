'use strict';
// Every child process must be started with windowsHide:true (user seq 7540: terminals kept flashing). The hub runs without
// a console, so a console program it (or a test's mock CLI inside it) starts without windowsHide gets its own window.
// Allowed values: true, or HIDE_CONSOLE (managed-codex/codex-app-server pass false on purpose inside the resident host,
// which owns a hidden console the CLI should inherit). Comments and strings are ignored; code inside template literals
// (mock CLIs written by tests) is checked as code too. 솔's review: "windowsHide: false", a commented-out option and
// "spawn (" with a space all used to pass.
const fs=require('node:fs');
const path=require('node:path');
const CALL=/\b(spawn|spawnSync|execFile|execFileSync|execSync|fork)\s*\(/g;
// Split only at the current nesting level; mask() has already hidden strings and comments.
function parts(s){
  const result=[]; let start=0; const stack=[];
  for(let i=0;i<s.length;i++){
    const c=s[i];
    if('([{'.includes(c))stack.push(c);
    else if(')]}'.includes(c))stack.pop();
    else if(c===','&&!stack.length){result.push(s.slice(start,i));start=i+1;}
  }
  result.push(s.slice(start)); return result;
}
function hidesWindow(name,args){
  const a=parts(args).map(x=>x.trim());
  // execSync takes (command, options); the others accept either (command, options)
  // or (command, args, options). Never inspect objects embedded in the args array.
  const options=name==='execSync'?a[1]:(a[1]?.startsWith('{')?a[1]:a[2]);
  if(!options || !options.startsWith('{') || !options.endsWith('}'))return false;
  let hidden=false;
  for(const property of parts(options.slice(1,-1))){
    const p=property.trim();
    // A later spread or computed property can overwrite an earlier value.
    if(p.startsWith('...') || p.startsWith('[') || /^["']/.test(p))hidden=false;
    else if(/^windowsHide\s*:/.test(p))hidden=/^windowsHide\s*:\s*(?:true|HIDE_CONSOLE)\s*$/.test(p);
    else if(/^(?:get\s+|set\s+|async\s+)?windowsHide\b/.test(p))hidden=false;
  }
  return hidden;
}

// Blank out comments and string contents (same length, newlines kept) and collect template-literal bodies as extra code.
function mask(src){
  const out=src.split(''), nested=[];
  const blank=(a,b)=>{for(let k=a;k<b;k++)if(out[k]!=='\n')out[k]=' ';};
  let i=0, prev='';
  while(i<src.length){
    const c=src[i], n=src[i+1];
    if(c==='/'&&n==='/'){const e=src.indexOf('\n',i);const end=e<0?src.length:e;blank(i,end);i=end;continue;}
    if(c==='/'&&n==='*'){const e=src.indexOf('*/',i+2);const end=e<0?src.length:e+2;blank(i,end);i=end;continue;}
    if(c==='"'||c==="'"){let j=i+1;for(;j<src.length&&src[j]!==c&&src[j]!=='\n';j++)if(src[j]==='\\')j++;blank(i+1,j);i=j+1;prev=c;continue;}
    if(c==='`'){let j=i+1;for(;j<src.length&&src[j]!=='`';j++)if(src[j]==='\\')j++;nested.push(src.slice(i+1,j));blank(i+1,j);i=j+1;prev=c;continue;}
    if(c==='/'&&(!prev||/[(,=:[!&|?{};+\-*%<>~^]/.test(prev))){
      // Regex literal: skip to the closing "/" outside a character class.
      let j=i+1,cls=false;for(;j<src.length&&src[j]!=='\n';j++){if(src[j]==='\\'){j++;continue;}if(src[j]==='[')cls=true;else if(src[j]===']')cls=false;else if(src[j]==='/'&&!cls)break;}
      blank(i+1,j);i=j+1;prev='/';continue;
    }
    if(!/\s/.test(c))prev=c;
    i++;
  }
  return {code:out.join(''),nested};
}
function findBad(src,label){
  const bad=[];
  const {code,nested}=mask(src);
  CALL.lastIndex=0;let m;
  while((m=CALL.exec(code))){
    if(/\bfunction\s*$/.test(code.slice(Math.max(0,m.index-12),m.index)))continue;
    let depth=0,i=m.index+m[0].length-1;
    for(;i<code.length;i++){if(code[i]==='(')depth++;else if(code[i]===')'&&!--depth)break;}
    const call=code.slice(m.index,i+1);
    if(!hidesWindow(m[1],code.slice(m.index+m[0].length,i)))bad.push(label+':'+code.slice(0,m.index).split('\n').length+'  '+src.slice(m.index,i+1).replace(/\s+/g,' ').slice(0,120));
  }
  for(const inner of nested)if(CALL.test(inner.replace(/\\n/g,'\n'))){CALL.lastIndex=0;bad.push(...findBad(inner.replace(/\\n/g,'\n').replace(/\\'/g,"'"),label+' (template)'));}
  CALL.lastIndex=0;
  return bad;
}

// The checker itself: the three shapes from the review must fail, real options must pass.
const selfBad=[
  "spawn('node', [], {windowsHide: false});",
  "spawn('node', [], {/* windowsHide: true */});",
  "spawn ('node', []);",
  "execFile('git', ['x'], {cwd:'w'}); // windowsHide:true",
  "const s=`spawn(process.execPath,[a],{stdio:'pipe'})`;",
  "spawn('node', [JSON.stringify({windowsHide:true})], {stdio:'pipe'});",
  "spawn('node', [], {windowsHide:true, ...options});",
  "spawn('node', [], {windowsHide:true, windowsHide:false});",
  "spawn('node', [], {windowsHide:true, ['windowsHide']:false});",
  "spawn('node', [], {windowsHide:true, 'windowsHide':false});",
];
const selfGood=[
  "spawn('node', [], {windowsHide: true});",
  "spawn('node', [], {stdio:'ignore', windowsHide:HIDE_CONSOLE});",
  "spawn('node', [], {...options, windowsHide:true});",
  "// spawn('node', [])",
  "const msg='spawn(node) failed';",
  "const re=/spawn\\(/; function spawn(a){}",
];
for(const s of selfBad)if(!findBad(s,'self').length)throw Error('checker missed: '+s);
for(const s of selfGood){const b=findBad(s,'self');if(b.length)throw Error('checker false alarm: '+s+' → '+b.join(' | '));}

const files=fs.readdirSync(__dirname).filter(f=>/\.(cjs|mjs)$/.test(f))
  .concat(fs.readdirSync(path.join(__dirname,'remote-site')).filter(f=>/\.(cjs|mjs)$/.test(f)).map(f=>path.join('remote-site',f)));
const bad=files.flatMap(f=>findBad(fs.readFileSync(path.join(__dirname,f),'utf8'),f));
if(bad.length){console.error('Child processes without windowsHide:true (they flash a console window):\n'+bad.join('\n'));process.exit(1);}
console.log('Passed: every spawn/execFile/fork in '+files.length+' files sets windowsHide:true (or HIDE_CONSOLE); the checker rejects false, commented-out and "spawn (" forms.');

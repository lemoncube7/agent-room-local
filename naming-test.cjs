'use strict';
// 화면 용어 검사 (사용자 요청 seq 6635): docs/architecture/09-glossary.md 표의 "쓰지 않을 말"(백틱 안)이
// 화면 문구에 다시 들어왔는지 본다. 대상: index.html · remote-site/page.html의 HTML 텍스트·aria-label·title·
// placeholder와 한글이 든 JS 문자열, hub.cjs의 한글이 든 문자열(방에 남기는 안내). 주석과 코드 이름은 보지 않는다.
// 기본 화면은 개발 용어, 쉬운 말은 index.html의 PLAIN_TERMS 표(naming-ok 줄)에서만 쓴다.
// 실행: node naming-test.cjs  (위반이 있으면 파일:줄과 함께 실패)
const fs=require('node:fs');
const path=require('node:path');
const root=__dirname;
const glossary=fs.readFileSync(path.join(root,'docs/architecture/09-glossary.md'),'utf8');
const banned=[];
for(const line of glossary.split(/\r?\n/)){
  const cells=line.split('|').map(s=>s.trim());
  if(cells.length<6||!cells[4]||cells[1].startsWith('화면 이름')||/^-+$/.test(cells[1]))continue;
  for(const m of cells[4].matchAll(/`([^`]+)`/g))banned.push({word:m[1],use:cells[1]});
}
if(banned.length<20)throw Error('glossary table not found or too small ('+banned.length+' words)');

// Strip comments but keep line numbers.
const blank=t=>t.replace(/[^\n]/g,' ');
function stripJsComments(src){
  let out='',i=0,quote=null;
  while(i<src.length){
    const c=src[i],n=src[i+1];
    if(quote){out+=c;if(c==='\\'){out+=n??'';i+=2;continue;}if(c===quote)quote=null;i++;continue;}
    if(c==='"'||c==="'"||c==='`'){quote=c;out+=c;i++;continue;}
    if(c==='/'&&n==='/'){const end=src.indexOf('\n',i);const stop=end<0?src.length:end;out+=blank(src.slice(i,stop));i=stop;continue;}
    if(c==='/'&&n==='*'){const end=src.indexOf('*/',i+2);const stop=end<0?src.length:end+2;out+=blank(src.slice(i,stop));i=stop;continue;}
    out+=c;i++;
  }
  return out;
}
const hangul=/[가-힣]/;
// Visible pieces of a file: [{line,text}]
function pieces(file){
  const src=fs.readFileSync(path.join(root,file),'utf8');
  const out=[];
  const lineAt=index=>src.slice(0,index).split('\n').length;
  if(file.endsWith('.html')){
    // HTML comments out, scripts handled as JS, styles out.
    let html=src.replace(/<!--[\s\S]*?-->/g,blank).replace(/<style[\s\S]*?<\/style>/g,blank);
    html=html.replace(/(<script[^>]*>)([\s\S]*?)(<\/script>)/g,(all,open,body,close)=>open+stripJsComments(body)+close);
    const scripts=[];
    html.replace(/<script[^>]*>([\s\S]*?)<\/script>/g,(all,body,offset)=>{scripts.push([offset,offset+all.length]);return all;});
    const inScript=index=>scripts.some(([a,b])=>index>=a&&index<b);
    for(const m of html.matchAll(/>([^<>]+)</g))if(!inScript(m.index)&&hangul.test(m[1])||/REMOTE_DEVICE_KEY/.test(m[1])&&!inScript(m.index))out.push({line:lineAt(m.index),text:m[1]});
    for(const m of html.matchAll(/(?:aria-label|title|placeholder)="([^"]*)"/g))out.push({line:lineAt(m.index),text:m[1]});
    for(const m of html.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g))if(inScript(m.index)&&hangul.test(m[2]))out.push({line:lineAt(m.index),text:m[2]});
  }else{
    const js=stripJsComments(src);
    for(const m of js.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g))if(hangul.test(m[2]))out.push({line:lineAt(m.index),text:m[2]});
  }
  return out;
}
const problems=[];
for(const file of ['index.html','remote-site/page.html','hub.cjs']){
  const raw=fs.readFileSync(path.join(root,file),'utf8').split('\n');
  for(const {line,text} of pieces(file))if(!/naming-ok/.test(raw[line-1]||''))for(const {word,use} of banned)if(text.includes(word))problems.push(file+':'+line+' "'+word+'" → '+use+'  ['+text.trim().slice(0,80)+']');
}
if(problems.length){
  console.error('화면 용어 위반 '+problems.length+'건 (docs/architecture/09-glossary.md 기준):\n'+problems.join('\n'));
  process.exit(1);
}
console.log('Passed: naming check ('+banned.length+' banned words, PC · remote · hub visible text).');

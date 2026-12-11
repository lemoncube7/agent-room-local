import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {handlePublicShare} from './handler.mjs';
const browser='C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
if(!existsSync(browser)){console.log('SKIP: Edge is not installed');process.exit(0);}
const dir=mkdtempSync(path.join(tmpdir(),'ar-share-layout-'));
try{
 const db={prepare(sql){return {bind(){return this;},async first(){return {mode:'fixed'};},async all(){return {results:[{seq:1,name:'Agent',created:'2026-01-01',text:'https://example.com/'+('longtoken'.repeat(80))+'\n'+('Long message '.repeat(100))}]};}};},async batch(){return [];}};
 const response=await handlePublicShare(new Request('https://example.com/share/11111111-1111-4111-8111-111111111111'),{DB:db});
 assert.equal(response.status,200);
 const html=(await response.text()).replace('</main>',`</main><script>document.body.dataset.overflow=String(document.documentElement.scrollWidth>document.documentElement.clientWidth);document.body.dataset.articleOverflow=String(document.querySelector('article').scrollWidth>document.querySelector('article').clientWidth);</script>`);
 const file=path.join(dir,'share.html');writeFileSync(file,html);
 for(const width of [390,1280]){
  const result=spawnSync(browser,['--headless','--disable-gpu','--no-first-run','--user-data-dir='+path.join(dir,'edge-'+width),'--window-size='+width+',800','--dump-dom',pathToFileURL(file).href],{encoding:'utf8',windowsHide:true,timeout:25000});
  assert.equal(result.status,0,'headless Edge completed');
  assert.match(result.stdout,/data-overflow="false"/,'page fits viewport at '+width);
  assert.match(result.stdout,/data-article-overflow="false"/,'long message fits card at '+width);
 }
 console.log('Passed: actual shared page fits mobile and desktop viewports with a long URL and message.');
}finally{if(path.dirname(dir)===tmpdir()&&path.basename(dir).startsWith('ar-share-layout-'))rmSync(dir,{recursive:true,force:true,maxRetries:3,retryDelay:200});}

'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {randomBytes}=require('node:crypto');
const run=promisify(execFile);
const randomName=()=>'agent-room-'+randomBytes(6).toString('hex');
const cloud='https://api.cloudflare.com/client/v4';

async function wrangler(args){
  const cli=path.join(path.dirname(process.execPath),'node_modules/npm/bin/npx-cli.js');
  if(!fs.existsSync(cli))throw Error('Node 설치에 포함된 npm을 찾을 수 없습니다. npm이 포함된 Node.js로 다시 시작하세요.');
  try{
    const {stdout}=await run(process.execPath,[cli,'--yes','wrangler@4',...args],{
      cwd:require('node:os').tmpdir(),windowsHide:true,timeout:args[0]==='login'?300000:120000,
      maxBuffer:1024*1024,env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
    return stdout.trim();
  }catch{throw Error('Wrangler를 실행하지 못했습니다. 인터넷 연결과 Cloudflare 브라우저 승인을 확인한 뒤 다시 시도하세요.');}
}

function workerUpload(root,state,updating=false){
  const parts=new FormData();
  const metadata={main_module:'worker.mjs',compatibility_date:'2026-01-01',bindings:[
    {type:'d1',name:'DB',id:state.db},{type:'secret_text',name:'REMOTE_DEVICE_KEY',text:state.key},
    {type:'secret_text',name:'REMOTE_ACCESS_PASSWORD',text:state.password}]};
  if(updating){metadata.bindings=metadata.bindings.slice(0,1);metadata.keep_bindings=['secret_text'];}
  parts.append('metadata',new Blob([JSON.stringify(metadata)],{type:'application/json'}),'metadata.json');
  const read=file=>fs.readFileSync(path.join(root,'remote-site',file),'utf8');
  const version=JSON.parse(read('release.json')).siteVersion;
  if(typeof version!=='string'||!/^\d+\.\d+\.\d+$/.test(version))throw Error('배포할 Site 버전이 올바르지 않아요.');
  const source=read('handler.mjs');
  const handler=source.replace(/^import release from '\.\/release\.json' with \{type:'json'\};/m,"import release from './release-metadata.mjs';");
  if(handler===source)throw Error('Worker에 사용할 Site 버전 모듈을 연결하지 못했어요.');
  const main=read('cloudflare/worker.mjs').replace("'../handler.mjs'","'./handler.mjs'").replace("'../page.html'","'./page.html'").replace("'../pwa.mjs'","'./pwa.mjs'").replace("'../icons.mjs'","'./icons.mjs'").replace("'../shared-room.mjs'","'./shared-room.mjs'");
  for(const [name,type,body] of [['worker.mjs','application/javascript+module',main],['push.mjs','application/javascript+module',read('cloudflare/push.mjs')],['push-payload.mjs','application/javascript+module',read('cloudflare/push-payload.mjs')],['handler.mjs','application/javascript+module',handler],['release-metadata.mjs','application/javascript+module','export default '+JSON.stringify({siteVersion:version})+';'],['shared-room.mjs','application/javascript+module',read('shared-room.mjs')],['shared-witness.mjs','application/javascript+module',read('shared-witness.mjs')],['page.html','text/plain',read('page.html')],['pwa.mjs','application/javascript+module',read('pwa.mjs')],['icons.mjs','application/javascript+module',read('icons.mjs')]]){
    parts.append(name,new Blob([body],{type}),name);
  }
  return parts;
}

function createSetup({root,local,connect,fetcher=fetch,cli=wrangler}){
  const file=path.join(local,'cloudflare-setup.json');
  let status={phase:'idle',message:''},busy=false,loginAllowed=false;
  const set=(phase,message,more={})=>{status={phase,message,...more};};
  const read=()=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
  const save=s=>{fs.writeFileSync(file+'.tmp',JSON.stringify(s),{mode:0o600});fs.renameSync(file+'.tmp',file);};
  const json=(method,body)=>({method,body:JSON.stringify(body),headers:{'Content-Type':'application/json'}});
  async function provision(choice){
    let saved=read();
    set('working','Cloudflare 로그인 확인 중');
    let auth;
    const token=async()=>{const raw=await cli(['auth','token','--json']);try{return JSON.parse(raw);}catch{throw Error('Wrangler 인증 응답을 확인하지 못했습니다.');}};
    try{auth=await token();}catch{
      // 로그인이 필요해도 브라우저를 바로 열지 않는다. 먼저 할 일을 안내하고 사용자가 버튼을 눌러야(login()) 연다.
      if(!loginAllowed){
        set('login','Cloudflare 로그인이 필요해요. 아래 버튼을 누르면 브라우저에 Cloudflare 로그인 창이 열려요.\n1. 계정으로 로그인하세요(계정이 없으면 무료로 가입하세요).\n2. 권한 요청 화면에서 Allow를 눌러 승인하세요.\n3. 승인하면 앱이 나머지 설정을 자동으로 이어서 해요.');
        return;
      }
      loginAllowed=false;
      set('working','브라우저에서 Cloudflare 로그인을 하고 Allow를 누른 뒤 이 화면으로 돌아오세요.');
      await cli(['login']);auth=await token();
    }
    if(!auth?.token)throw Error('Wrangler OAuth 로그인이 필요합니다.');
    async function api(route,options={}){
      const r=await fetcher(cloud+route,{...options,redirect:'error',signal:AbortSignal.timeout(60000),
        headers:{...options.headers,Authorization:'Bearer '+auth.token}});
      const data=await r.json().catch(()=>null);
      if(!r.ok||!data?.success){
        const detail=data?.errors?.[0]||{};
        const message=detail.code===10034?'Cloudflare 계정 이메일 인증을 완료한 뒤 다시 시도하세요.':'Cloudflare 요청 실패 (HTTP '+r.status+(detail.code?', 코드 '+detail.code:'')+').';
        throw Object.assign(Error(message),{status:r.status,code:detail.code,nameTaken:/already (?:been )?(?:taken|registered|used|exists)|not available|unavailable/i.test(String(detail.message||''))});
      }
      return data.result;
    }
    const accounts=await api('/accounts?per_page=50');
    const requested=choice||saved?.account;
    const account=requested?accounts.find(a=>a.id===requested):accounts.length===1?accounts[0]:null;
    if(!account){
      if(!accounts.length)throw Error('사용할 수 있는 Cloudflare 계정이 없습니다.');
      set('account','배포할 Cloudflare 계정을 선택하세요.',{accounts:accounts.map(({name,id})=>({name,id}))});return;
    }
    if(saved&&saved.account!==account.id)throw Error('이 PC에서 설정을 시작한 Cloudflare 계정으로 로그인하세요.');
    if(!saved){
      saved={account:account.id,name:randomName(),key:randomBytes(32).toString('hex'),password:randomBytes(24).toString('base64url')};save(saved);
    }
    const base='/accounts/'+account.id;
    const dashboard='https://dash.cloudflare.com/'+account.id+'/workers/onboarding';
    set('working','workers.dev 주소 확인 중');
    let sub;
    try{sub=(await api(base+'/workers/subdomain'))?.subdomain;}catch(e){
      if(e.status===403&&e.code!==10034){set('attention','Cloudflare에서 workers.dev 등록 상태와 계정 권한을 확인하세요.',{url:dashboard});return;}
      if(e.status!==404&&e.code!==10007)throw e;
    }
    if(!sub){
      try{
        for(let attempt=0;attempt<5;attempt++){
          const candidate=attempt===0?saved.name:randomName();
          try{sub=(await api(base+'/workers/subdomain',json('PUT',{subdomain:candidate})))?.subdomain;break;}
          catch(error){
            if(!(error.status===409||error.nameTaken)||attempt===4)throw error;
            const current=await api(base+'/workers/subdomain').catch(e=>{if(e.status===404||e.code===10007)return null;throw e;});
            if(current?.subdomain){sub=current.subdomain;break;}
          }
        }
      }
      catch(e){
        if(e.code===10034)throw e;
        set('attention','Cloudflare에서 workers.dev 주소 등록을 완료한 뒤 다시 시도하세요.',{url:dashboard});return;
      }
    }
    if(!/^[a-z0-9-]+$/i.test(sub||''))throw Error('Cloudflare에서 workers.dev 주소를 확인하지 못했습니다.');
    set('working','D1 데이터베이스 준비 중');
    if(!saved.db){
      const dbs=await api(base+'/d1/database?name='+saved.name);
      const existing=dbs.find(d=>d.name===saved.name);
      const database=existing||await api(base+'/d1/database',json('POST',{name:saved.name}));
      if(!database?.uuid)throw Error('D1 데이터베이스 식별자를 확인하지 못했습니다.');
      saved.db=database.uuid;save(saved);
    }
    const sql=async statement=>{
      const rows=await api(base+'/d1/database/'+saved.db+'/query',json('POST',{sql:statement}));
      if(!Array.isArray(rows)||rows.some(r=>r.success===false))throw Error('D1 스키마 적용 실패');
      return rows[0]?.results||[];
    };
    for(const filename of ['schema.sql','0001_multiple_rooms.sql','0002_remote_state.sql','0003_remote_command_id.sql','0004_multi_node.sql','0005_web_push.sql','0006_remote_source.sql','0007_web_push_payload.sql']){
      const content=fs.readFileSync(path.join(root,'remote-site',filename),'utf8').replaceAll('--> statement-breakpoint','');
      for(let statement of content.split(';').map(s=>s.trim()).filter(Boolean)){
        const add=/^ALTER TABLE (\w+) ADD COLUMN (\w+)/i.exec(statement);
        if(add&&(await sql('PRAGMA table_info('+add[1]+')')).some(c=>c.name===add[2]))continue;
        statement=statement.replace(/^CREATE (TABLE|INDEX) (?!IF NOT EXISTS)/i,'CREATE $1 IF NOT EXISTS ');
        await sql(statement);
      }
    }
    set('working','Worker와 접속 인증 설정 중');
    const script=base+'/workers/scripts/'+saved.name;
    await api(script,{method:'PUT',body:workerUpload(root,saved)});
    await api(script+'/subdomain',json('POST',{enabled:true}));
    const site='https://'+saved.name+'.'+sub+'.workers.dev';
    saved.pendingSite=site;save(saved);
    // A newly registered workers.dev subdomain or script can take a few minutes to resolve, so wait up to ~3 minutes.
    let verified=false,last='';
    const started=Date.now();
    while(!verified&&Date.now()-started<180000){
      set('working','실제 주소에서 비밀번호·PC 연결 키·DB 확인 중 ('+Math.round((Date.now()-started)/1000)+'초, 새 주소는 몇 분 걸릴 수 있어요)');
      try{
        const check=await fetcher(site+'/api/room/setup-check',{headers:{'x-agent-room-key':saved.key,Authorization:'Bearer '+saved.password},redirect:'error',signal:AbortSignal.timeout(8000)});
        verified=check.ok&&(await check.json().catch(()=>({}))).ready===true;
        if(!verified)last='HTTP '+check.status+(check.status===403?' (키 또는 비밀번호 불일치)':check.status===404?' (Worker가 아직 배포되지 않음)':check.status>=500?' (Worker 또는 DB 오류)':'');
      }catch(error){last=/ENOTFOUND|getaddrinfo/i.test(String(error?.cause?.code||error?.message))?'주소를 아직 찾을 수 없음 (DNS 전파 대기)':String(error?.cause?.code||error?.message||error);}
      if(!verified)await new Promise(r=>setTimeout(r,5000));
    }
    if(!verified)throw Error('Worker 배포 후 연결 확인을 마치지 못했습니다 ('+last+'). 설정은 저장돼 있으니 다시 시도하면 이어서 확인합니다. 주소: '+site);
    const mode=connect(site,saved.key);
    saved.site=site;save(saved);set('done','원격 연결을 확인했습니다.',{site,mode});
  }
  return {
    start(account){
      if(!busy){busy=true;provision(account).catch(e=>set('error',e.message)).finally(()=>{busy=false;});}
      return status;
    },
    // 사용자가 '로그인 창 열기'를 눌렀을 때만 호출된다. 다음 provision에서 한 번만 cli login을 허용한다.
    login(account){
      if(busy)return status;
      loginAllowed=true;
      return this.start(account);
    },
    status(){if(status.phase==='idle'){const s=read();if(s?.site)return {phase:'done',message:'마지막으로 설정한 원격 주소',site:s.site};}return status;},
    link(){const s=read();if(!s?.site)throw Error('원격 설정을 먼저 완료하세요.');return s.site+'/_connect#'+s.password;}
  };
}
async function updateExistingWorker({root,local,site,fetcher=fetch,cli=wrangler}){
  const saved=JSON.parse(fs.readFileSync(path.join(local,'cloudflare-setup.json'),'utf8'));
  const target=new URL(site), registered=new URL(saved.site);
  if(target.href!==registered.href||target.protocol!=='https:'||target.pathname!=='/'||target.search||target.hash||
     !/^[0-9a-f]{32}$/i.test(saved.account||'')||!/^[a-z0-9-]+$/.test(saved.name||'')||
     !/^[0-9a-f-]{36}$/i.test(saved.db||'')||target.hostname.split('.')[0]!==saved.name||
     !/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(target.hostname)||!saved.password)
    throw Error('현재 원격 주소와 이 PC에 저장된 Cloudflare 배포 정보가 일치하지 않아요.');
  const expected=JSON.parse(fs.readFileSync(path.join(root,'remote-site','release.json'),'utf8')).siteVersion;
  if(!/^\d+\.\d+\.\d+$/.test(expected))throw Error('배포할 Site 버전이 올바르지 않아요.');
  let token=process.env.CLOUDFLARE_API_TOKEN;
  if(!token){
    try{token=JSON.parse(await cli(['auth','token','--json'])).token;}catch{}
  }
  if(!token)throw Object.assign(Error('기존 Worker를 관리하는 계정으로 Wrangler에 로그인하거나 배포 세션에 API 토큰을 설정해 주세요.'),{code:'AUTH_REQUIRED'});
  const endpoint=cloud+'/accounts/'+saved.account+'/workers/scripts/'+saved.name;
  async function api(suffix,options={}){
    const res=await fetcher(endpoint+suffix,{...options,headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(60000)});
    const data=await res.json().catch(()=>null);
    if(!res.ok||data?.success!==true){
      const stage=options.method==='PUT'?'코드 업로드':'설정 조회';
      const codes=Array.isArray(data?.errors)?data.errors.slice(0,4).map(error=>error?.code).filter(Number.isInteger):[];
      const auth=[401,403].includes(res.status)||codes.includes(10000)||codes.includes(9109);
      const detail='HTTP '+res.status+(codes.length?', Cloudflare '+codes.join(', '):'');
      throw Object.assign(Error('Cloudflare Worker '+stage+' 실패 ('+detail+').'+(auth?' 배포 계정과 권한을 확인해 주세요.':'')),{code:auth?'AUTH_REQUIRED':'DEPLOY_FAILED'});
    }
    return data.result;
  }
  const settings=await api('/settings');
  const bindings=settings?.bindings;
  if(!Array.isArray(bindings)||!bindings.some(b=>b.name==='DB'&&b.type==='d1'&&(b.id||b.database_id)===saved.db)||
     !['REMOTE_DEVICE_KEY','REMOTE_ACCESS_PASSWORD'].every(name=>bindings.some(b=>b.type==='secret_text'&&b.name===name))||
     bindings.some(b=>b.type!=='secret_text'&&b.name!=='DB'))
    throw Error('운영 Worker의 D1 또는 바인딩 구성이 저장된 설정과 달라 배포를 중단했어요.');
  async function liveVersion(){
    const response=await fetcher(new URL('/api/room/browser',target),{headers:{Authorization:'Bearer '+saved.password},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(6000)});
    return response.ok?(await response.json()).siteVersion:null;
  }
  if(!await liveVersion().catch(()=>null))throw Error('현재 원격 주소에서 저장된 접속 정보로 Site 응답을 확인하지 못했어요.');
  await api('',{method:'PUT',body:workerUpload(root,saved,true)});
  for(let attempt=0;attempt<8;attempt++){
    if(await liveVersion().catch(()=>null)===expected)return {site:target.origin,siteVersion:expected};
    if(attempt<7)await new Promise(resolve=>setTimeout(resolve,2000));
  }
  throw Error('Worker 업로드는 완료됐지만 운영 주소의 Site '+expected+' 응답을 확인하지 못했어요.');
}

module.exports={createSetup,updateExistingWorker};

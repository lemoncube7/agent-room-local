import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {handleRoom,handlePublicShare,handleHostedShare} from './handler.mjs';
import {handleSharedRoom} from './shared-room.mjs';
import relay from '../remote-sync.cjs';

const db=new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
db.exec(readFileSync(new URL('./0001_multiple_rooms.sql',import.meta.url),'utf8'));
db.exec(readFileSync(new URL('./0003_remote_command_id.sql',import.meta.url),'utf8'));
db.exec(readFileSync(new URL('./0006_remote_source.sql',import.meta.url),'utf8'));
const make=(sql,args=[])=>({
 bind:(...values)=>make(sql,values),
 run:async()=>db.prepare(sql).run(...args),
 first:async()=>db.prepare(sql).get(...args),
 all:async()=>({results:db.prepare(sql).all(...args)})
});
const key='test-only-device-key-with-32-characters';
const env={REMOTE_DEVICE_KEY:key,REMOTE_OWNER_ID:'owner',DB:{prepare:make,batch:ops=>Promise.all(ops.map(op=>op.run()))}};
const origin='https://agent-room.test';
{
const sharedPrepared=(sql,args=[])=>{
 const stmt=db.prepare(sql);
 const runSync=()=>({meta:stmt.run(...args)});
 const allSync=()=>({results:stmt.all(...args)});
 return {bind:(...values)=>sharedPrepared(sql,values),sql,args,runSync,allSync,run:async()=>runSync(),first:async()=>stmt.get(...args),all:async()=>allSync()};
};
const sharedDb={prepare:sharedPrepared,batch:async ops=>{
 db.exec('BEGIN');
 try{const results=ops.map(op=>/^\s*SELECT\b/i.test(op.sql)?op.allSync():op.runSync());db.exec('COMMIT');return results;}
 catch(error){db.exec('ROLLBACK');throw error;}
}};
const shared=(path,{method='GET',key,body,owner=false}={})=>handleSharedRoom(new Request(origin+'/api/shared/v1/rooms'+path,{
 method,headers:key?{Authorization:'Bearer '+key}:{},body:body===undefined?undefined:JSON.stringify(body)
}),sharedDb,owner);
const createShared={method:'POST',body:{name:'Shared',displayName:'Owner',deviceName:'Owner PC'}};
assert.equal((await shared('',createShared)).status,403);
const sharedOwner=await (await shared('',{...createShared,owner:true})).json();
const sharedPath='/'+sharedOwner.roomId;
const invite=await (await shared(sharedPath+'/invites',{method:'POST',key:sharedOwner.deviceKey,body:{expiresInSeconds:60}})).json();
const claim={method:'POST',body:{inviteToken:invite.inviteToken,displayName:'Guest',deviceName:'Guest PC'}};
const claims=await Promise.all([shared(sharedPath+'/join',claim),shared(sharedPath+'/join',claim)]);
assert.deepEqual(claims.map(r=>r.status).sort(),[201,409]);
const joined=await claims.find(r=>r.status===201).json();
assert.equal(db.prepare('SELECT count(*) n FROM shared_devices').get().n,2);
assert.notEqual(db.prepare('SELECT key_hash FROM shared_devices WHERE id=?').get(joined.deviceId).key_hash,joined.deviceKey);
const message={method:'POST',key:joined.deviceKey,body:{requestId:'same',kind:'message',text:'Hello',authorId:sharedOwner.participantId}};
const first=await shared(sharedPath+'/events',message);
assert.equal(first.status,201);
const accepted=(await first.json()).event;
assert.equal(accepted.authorId,joined.participantId);
assert.equal(accepted.deviceId,joined.deviceId);
assert.equal(accepted.seq,1);
assert.deepEqual((await (await shared(sharedPath+'/events',message)).json()).event,accepted);
assert.equal((await shared(sharedPath+'/events',{...message,body:{...message.body,text:'Different'}})).status,409);
assert.equal((await shared(sharedPath+'/events',{...message,body:{...message.body,kind:'call'}})).status,400);
assert.equal((await shared('/other/events',{key:joined.deviceKey})).status,403);
assert.deepEqual(await (await shared(sharedPath+'/events?after=1',{key:sharedOwner.deviceKey})).json(),{events:[],nextAfter:1,hasMore:false});
assert.equal((await shared(sharedPath+'/participants/'+joined.participantId,{method:'DELETE',key:joined.deviceKey})).status,403);
assert.equal((await shared(sharedPath+'/participants/'+joined.participantId,{method:'DELETE',key:sharedOwner.deviceKey})).status,200);
assert.equal((await shared(sharedPath+'/events',{key:joined.deviceKey})).status,403);
assert.equal((await shared(sharedPath+'/events',message)).status,403);
console.log('Passed: shared room invite race, authenticated authorship, idempotent writes, cursor and revocation.');
// Site witness votes are bound to an authenticated room device, durable voter roster and committed prefix.
{
 const owner=await (await shared('',{method:'POST',owner:true,body:{name:'Witness',displayName:'Owner',deviceName:'Owner PC'}})).json();
 const path='/'+owner.roomId;
 const invite=await (await shared(path+'/invites',{method:'POST',key:owner.deviceKey,body:{expiresInSeconds:60}})).json();
 const guest=await (await shared(path+'/join',{method:'POST',body:{inviteToken:invite.inviteToken,displayName:'Guest',deviceName:'Guest PC'}})).json();
 const election=await shared(path+'/election',{method:'POST',key:owner.deviceKey,body:{activate:true,
   fingerprint:'a'.repeat(64),candidates:[{kind:'lan',origin:'https://192.168.1.10'}],lastSeq:0,lastHash:'0'.repeat(64)}});
 assert.equal(election.status,200);
 const state=await election.json();
 assert.equal(state.mode,'mesh');
 const vote={method:'POST',body:{term:state.epoch+1,last:{term:state.epoch,seq:state.seq,hash:state.hash},prefixHash:state.hash}};
 assert.equal((await shared(path+'/witness-vote',vote)).status,401,'witness vote requires a device key');
 const granted=await shared(path+'/witness-vote',{...vote,key:owner.deviceKey});
 assert.equal(granted.status,200);
 assert.deepEqual(await granted.json(),{term:state.epoch+1,granted:true});
 const retry=await shared(path+'/witness-vote',{...vote,key:owner.deviceKey});
 assert.equal(retry.status,200);
 assert.equal((await retry.json()).retry,true,'identical API retries return the existing vote');
 const duplicate=await shared(path+'/witness-vote',{...vote,key:guest.deviceKey});
 assert.equal(duplicate.status,409,'a competing device cannot receive a second vote in the same term');
 const stale=await shared(path+'/witness-vote',{...vote,key:guest.deviceKey,body:{...vote.body,prefixHash:'f'.repeat(64)}});
 assert.equal(stale.status,409,'a candidate with a mismatching committed prefix is denied');
 assert.equal((await shared('/'+crypto.randomUUID()+'/witness-vote',{...vote,key:owner.deviceKey})).status,403,
   'device credentials are room scoped');
}
console.log('Passed: authenticated Site witness vote route, retry idempotency, same-term exclusion, and committed-prefix checks.');
// Host-mode transition races Site appends; exactly one side may win, and a
// losing transition must import the newly committed legacy cursor and retry.
{
 const hostOwner=await (await shared('',{method:'POST',owner:true,body:{name:'Host race',displayName:'Owner',deviceName:'Owner PC'}})).json();
 const hostPath='/'+hostOwner.roomId;
 const hostInvite=await (await shared(hostPath+'/invites',{method:'POST',key:hostOwner.deviceKey,body:{expiresInSeconds:60}})).json();
 const hostGuest=await (await shared(hostPath+'/join',{method:'POST',body:{inviteToken:hostInvite.inviteToken,displayName:'Guest',deviceName:'Guest PC'}})).json();
 const legacyMessage={method:'POST',key:hostGuest.deviceKey,body:{kind:'message',requestId:'before-host',text:'Legacy history'}};
 assert.equal((await shared(hostPath+'/events',legacyMessage)).status,201);
 const concurrent=await Promise.all(Array.from({length:12},(_,index)=>shared(hostPath+'/events',{
   method:'POST',key:hostGuest.deviceKey,body:{kind:'message',requestId:'parallel-'+index,text:'Parallel '+index}
 })));
 assert.ok(concurrent.every(response=>response.status===201),'concurrent Site appends all receive a sequence');
 const beforeTransition=await (await shared(hostPath+'/events?after=0',{key:hostOwner.deviceKey})).json();
 assert.deepEqual(beforeTransition.events.map(event=>event.seq),Array.from({length:13},(_,index)=>index+1));
 const publish={method:'PUT',key:hostOwner.deviceKey,body:{fingerprint:'a'.repeat(64),candidates:[{kind:'lan',origin:'https://192.168.1.2'}],legacyEnd:13}};
 const racingMessage={method:'POST',key:hostGuest.deviceKey,body:{kind:'message',requestId:'transition-race',text:'Race message'}};
 const [published,raced]=await Promise.all([shared(hostPath+'/host',publish),shared(hostPath+'/events',racingMessage)]);
 assert.ok([200,409].includes(published.status));
 assert.ok([201,409].includes(raced.status));
 if(published.status===409){
   assert.equal(raced.status,201,'Site append wins before the transition barrier');
   publish.body.legacyEnd=14;
   assert.equal((await shared(hostPath+'/host',publish)).status,200,'host can activate at the imported latest cursor');
 }else{
   assert.equal(raced.status,409,'legacy appends are rejected after host mode activates');
   assert.equal((await raced.json()).error.code,'host_mode_required');
 }
 const active=(await (await shared(hostPath+'/host',{key:hostGuest.deviceKey})).json()).host;
 assert.equal(active.legacyEnd,published.status===200?13:14);
 const accepted=await shared(hostPath+'/queue',{method:'POST',key:hostGuest.deviceKey,body:{kind:'message',requestId:'retry-me',text:'Temporary receipt'}});
 assert.equal(accepted.status,202);
 const firstQueue=await accepted.json();
 const retried=await (await shared(hostPath+'/queue',{method:'POST',key:hostGuest.deviceKey,body:{kind:'message',requestId:'retry-me',text:'Temporary receipt'}})).json();
 assert.equal(retried.queueId,firstQueue.queueId,'retry preserves the durable receipt ID');
 assert.equal((await shared(hostPath+'/queue',{method:'POST',key:hostGuest.deviceKey,body:{kind:'message',requestId:'retry-me',text:'Changed payload'}})).status,409);
 assert.equal((await shared(hostPath+'/queue',{key:hostGuest.deviceKey})).status,403,'participants cannot drain the temporary queue');
 assert.equal((await shared(hostPath+'/host',{method:'PUT',key:hostGuest.deviceKey,body:publish.body})).status,403,'participants cannot become the room host');
 const pending=await (await shared(hostPath+'/queue',{key:hostOwner.deviceKey})).json();
 assert.deepEqual(pending.items.map(item=>item.requestId),['retry-me']);
 assert.equal((await shared('/different-room/queue',{key:hostOwner.deviceKey})).status,403,'queue credentials are isolated by room');
 const history=await (await shared(hostPath+'/events?after=0',{key:hostOwner.deviceKey})).json();
 assert.deepEqual(history.events.map(event=>event.seq),Array.from({length:published.status===200?13:14},(_,index)=>index+1));
 console.log('Passed: concurrent sequence assignment, host transition barrier, cursor retry, room-scoped permissions, and durable idempotent temporary receipts.');
}
}
const browser={'oai-authenticated-user-id':'owner',origin};
const device={'x-agent-room-key':key};
const call=(route,headers,body)=>handleRoom(new Request(origin+'/api/room/'+route,{
 method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body)
}),env);
const id=crypto.randomUUID(), A=crypto.randomUUID(), B=crypto.randomUUID();
const rooms=[{id:A,name:'Zulu'},{id:B,name:'Alpha'}];
assert.equal((await call('browser',{},undefined)).status,403);
assert.equal((await call('device',{}, {rooms,acknowledged:[],events:[]})).status,403);
async function exchange(allowed=rooms,events=[],acknowledged=[],snapshot){
 const response=await call('device',device,{rooms:allowed,legacyRoom:A,events,acknowledged,snapshot});
 assert.equal(response.status,200);
 return response.json();
}
await exchange();
assert.deepEqual((await (await call('browser',browser)).json()).rooms,rooms);
await exchange(rooms,[],[],{members:[{id,room:A,name:'Agent',progress:{step:'Running',preview:'x'.repeat(260000)}}]});
const large=(await (await call('browser',browser)).json()).snapshot;
assert.equal(large.members[0].name,'Agent');
assert.equal(large.members[0].progress.step,'Running');
assert.equal(large.members[0].progress.preview,undefined);
assert.ok(Date.now()-large.syncedAt<5000);
assert.equal((await call('browser',browser,{id:crypto.randomUUID(),room:B,text:'{"__control":true,"control":"room_ranking"}'})).status,400);
assert.equal((await call('browser',browser,{id,room:B,text:'Message B'})).status,200);
assert.equal((await call('browser',browser,{id,room:B,text:'Message B'})).status,200);
assert.equal((await call('browser',browser,{id,room:A,text:'Message B'})).status,409);
assert.deepEqual((await exchange()).commands,[{id,text:'Message B',room:B}]);
// Site retains attachment contents through command delivery and deduplicates retries.
const attachmentId=crypto.randomUUID();
const attachment={name:'capture.png',data:Buffer.from('test attachment').toString('base64')};
const attachmentRequest={id:attachmentId,room:B,text:'Inspect',attachments:[attachment]};
assert.equal((await call('browser',browser,attachmentRequest)).status,200);
assert.equal((await call('browser',browser,attachmentRequest)).status,200);
const attachmentCommands=(await exchange()).commands.filter(command=>command.id===attachmentId);
assert.equal(attachmentCommands.length,1);
assert.deepEqual(JSON.parse(attachmentCommands[0].text),{__msg:true,text:'Inspect',attachments:[attachment]});
assert.equal((await call('browser',browser,{id:crypto.randomUUID(),room:B,text:'Too many',attachments:Array(6).fill(attachment)})).status,400);
await exchange(rooms,[],[attachmentId]);
const events=[{room:A,seq:1,name:'Codex',text:'Reply A',created:'2026-01-01',remoteSource:'direct'},{room:B,seq:2,name:'Claude',text:'Reply B',created:'2026-01-01',commandId:id}];
assert.deepEqual((await exchange(rooms,events,[id])).commands,[]);
const viewA=(await (await call('browser?room='+A,browser)).json()).events;
const viewB=(await (await call('browser?room='+B,browser)).json()).events;
assert.deepEqual(viewA.map(item=>item.text),['Reply A']);
assert.equal(viewA[0].remoteSource,'direct');
assert.deepEqual(viewB.map(item=>item.text),['Reply B']);
const shareCall=(payload,headers=device)=>call('device/share',headers,payload);
const publicView=(id,method='GET')=>handlePublicShare(new Request(origin+'/share/'+id,{method}),env);
const initialShare={action:'create',room:B,mode:'fixed',through:2,
 messages:[{seq:2,name:'Public author',text:'Snapshot message\nC:\\private\\capture.png',created:'2026-01-01',attachments:[attachment]}]};
assert.equal((await shareCall(initialShare,browser)).status,403);
assert.equal((await shareCall({...initialShare,through:1})).status,400);
const fixed=await (await shareCall(initialShare)).json();
const live=await (await shareCall({...initialShare,mode:'live'})).json();
assert.equal(fixed.url,origin+'/share/'+fixed.id);
const fixedPage=await publicView(fixed.id);
assert.equal(fixedPage.status,200);
assert.match(fixedPage.headers.get('cache-control'),/no-store/);
assert.equal(fixedPage.headers.get('referrer-policy'),'no-referrer');
const fixedHtml=await fixedPage.text();
assert.match(fixedHtml,/Snapshot message/);
assert.doesNotMatch(fixedHtml,/capture\.png|Reply B|test attachment/);
const longMessages=Array.from({length:4100},(_,i)=>({seq:i+1,name:'Long test',text:'Message '+(i+1)+' '+('x'.repeat(1000)),created:'2026-01-01'}));
const longShareResponse=await shareCall({action:'create',room:B,mode:'fixed',through:4100,messages:longMessages});
assert.equal(longShareResponse.status,200,'conversations over 500 messages and 1MB are supported');
const longShare=await longShareResponse.json();
assert.equal(db.prepare('SELECT count(*) n FROM public_share_messages WHERE share_id=?').get(longShare.id).n,4100,'all messages remain available');
assert.match(await (await publicView(longShare.id)).text(),/Message 4100/);
const older=await handlePublicShare(new Request(origin+'/share/'+longShare.id+'?before=4001'),env);
assert.match(await older.text(),/Message 4000/);
await shareCall({action:'revoke',room:B,id:longShare.id});
await exchange(rooms,[
 {room:B,seq:97,name:'Private author',text:'Private status',created:'2026-01-01'},
 {room:A,seq:98,name:'Agent',text:'Another room',shareName:'Agent',shareText:'Other public room',created:'2026-01-01'},
 {room:B,seq:99,name:'Private author',text:'Raw relay message',shareName:'Public author',shareText:'<script>future</script>\n/uploads/hidden.png',created:'2026-01-01'}
]);
assert.doesNotMatch(await (await publicView(fixed.id)).text(),/future/);
const liveHtml=await (await publicView(live.id)).text();
assert.match(liveHtml,/&lt;script&gt;future&lt;\/script&gt;/);
assert.doesNotMatch(liveHtml,/<script>|hidden\.png|Raw relay message|Private author|Private status|Other public room/);
assert.equal((await publicView(live.id,'POST')).status,404);
assert.deepEqual((await (await shareCall({action:'list',room:A})).json()).shares,[]);
assert.equal((await shareCall({action:'revoke',room:A,id:fixed.id})).status,200);
assert.equal((await publicView(fixed.id)).status,200);
assert.equal((await shareCall({action:'revoke',room:B,id:fixed.id},browser)).status,403);
assert.equal((await shareCall({action:'revoke',room:B,id:fixed.id})).status,200);
assert.equal((await publicView(fixed.id)).status,404);
assert.deepEqual((await (await shareCall({action:'list',room:B})).json()).shares.map(s=>s.id),[live.id]);
const hosted=(payload,signedIn=true,headers={origin},bearerVerified=false)=>handleHostedShare(
 new Request(origin+'/api/share',{method:'POST',headers,body:JSON.stringify(payload)}),env,signedIn,bearerVerified);
const hostedList={action:'list',room:B};
assert.equal((await hosted(hostedList,false)).status,403);
assert.equal((await hosted(hostedList,true,{origin:'https://other.test'})).status,403);
assert.deepEqual((await (await hosted(hostedList)).json()).points,[{seq:99,name:'Public author',text:'<script>future</script>\n<ATTACHMENT>'}]);
assert.equal((await hosted({action:'create',room:B,mode:'fixed',through:97})).status,409);
const hostedFixed=await (await hosted({action:'create',room:B,mode:'fixed',through:99,messages:[{seq:1,text:'client injection'}]})).json();
const hostedLive=await (await hosted({action:'create',room:B,mode:'live'})).json();
assert.equal(hostedLive.through,99);
await exchange(rooms,[{room:B,seq:100,name:'Private author',text:'Raw body',shareName:'Public author',shareText:'New authorized message',created:'2026-01-01'}]);
assert.doesNotMatch(await (await publicView(hostedFixed.id)).text(),/New authorized message|client injection|Private author/);
assert.match(await (await publicView(hostedLive.id)).text(),/New authorized message/);
assert.equal((await hosted({action:'revoke',room:B,id:hostedFixed.id})).status,200);
assert.equal((await publicView(hostedFixed.id)).status,404);
// Share UX improvements (#8000 items 9-13): 12k+ length, inline path masking, md/json, summary, asc/desc paging, filters
const longBody='앞부분 분석 '.repeat(1200)+'## 결론\n최종 결론 보존 확인 (커밋 a1b2c3d, v1.0.144)';
const uxMessages=[
  {seq:1,name:'나',text:'어',created:'2026-12-15T10:00:00Z'},
  {seq:2,name:'수소 4',text:'E:\\agentroomfolder\\agent-room-release\\hub.cjs 5346행의 unitSupervisor를 확인했습니다. (C:\\Users\\USER\\private\\key.txt 참고)',created:'2026-12-15T10:05:00Z'},
  {seq:3,name:'아스트라 6.3',text:longBody,created:'2026-12-15T10:10:00Z'},
  {seq:4,name:'네온 4',text:'방향 결정: 세션 교체는 매번 사용자 승인을 거치기로 합의했습니다.',created:'2026-12-15T10:15:00Z'}
];
const uxShare=await (await shareCall({action:'create',room:B,mode:'fixed',through:4,messages:uxMessages})).json();
const uxHtml=await (await publicView(uxShare.id)).text();
assert.match(uxHtml,/최종 결론 보존 확인/);
assert.match(uxHtml,/id="m-3"/);
assert.match(uxHtml,/&lt;REPO&gt;\/hub\.cjs 5346행의 unitSupervisor를 확인했습니다\./);
assert.doesNotMatch(uxHtml,/C:\\Users\\USER|agentroomfolder/);
assert.match(uxHtml,/&gt;어&lt;|<p>어<\/p>/,'default view must keep short approval');
const uxJsonRes=await handlePublicShare(new Request(origin+'/share/'+uxShare.id+'?format=json'),env);
assert.equal(uxJsonRes.status,200);
assert.match(uxJsonRes.headers.get('content-type'),/application\/json/);
assert.match(uxJsonRes.headers.get('x-robots-tag'),/noindex/);
const uxJson=await uxJsonRes.json();
assert.equal(uxJson.summary.totalCount,4);
assert.ok(uxJson.summary.commits.includes('a1b2c3d'));
assert.ok(uxJson.summary.versions.includes('v1.0.144'));
assert.match(uxJson.summary.timeRange.startKst,/KST/);
const uxMdRes=await handlePublicShare(new Request(origin+'/share/'+uxShare.id+'?format=md&order=asc'),env);
assert.equal(uxMdRes.status,200);
assert.match(uxMdRes.headers.get('content-type'),/text\/markdown/);
const uxMd=await uxMdRes.text();
assert.ok(uxMd.indexOf('[#1]')<uxMd.indexOf('[#4]'),'order=asc must sort ascending');
const uxMin=await (await handlePublicShare(new Request(origin+'/share/'+uxShare.id+'?format=json&min_chars=200'),env)).json();
assert.deepEqual(uxMin.messages.map(m=>m.seq),[3]);
const uxMinHtml=await (await handlePublicShare(new Request(origin+'/share/'+uxShare.id+'?min_chars=200'),env)).text();
assert.match(uxMinHtml,/전체 보기에서 원문 보기/);
const uxType=await (await handlePublicShare(new Request(origin+'/share/'+uxShare.id+'?format=json&type=report,decision'),env)).json();
assert.deepEqual(uxType.messages.map(m=>m.seq),[3,4]);
await shareCall({action:'revoke',room:B,id:uxShare.id});
assert.equal((await handlePublicShare(new Request(origin+'/share/'+uxShare.id+'?format=json'),env)).status,404);
assert.equal((await handlePublicShare(new Request(origin+'/share/'+uxShare.id+'?format=md'),env)).status,404);
assert.equal(viewB[0].commandId,id);
assert.ok(Number.isFinite(viewB[0].siteAcceptedAt));
const echoBatch=relay.buildRelayBatch([{room:B,seq:3,name:'User',body:'Message B',created:'2026-01-01',request:'remote:'+id}],{rooms,acknowledged:[]});
assert.equal(echoBatch.body.events[0].commandId,id);
await exchange([rooms[0]]);
assert.equal((await call('browser?room='+B,browser)).status,404);
assert.equal((await call('browser',browser,{id:crypto.randomUUID(),room:B,text:'Disabled'})).status,404);
const pauseId=crypto.randomUUID(), rankId=crypto.randomUUID();
const participant=crypto.randomUUID(), approval=crypto.randomUUID(), approvalCommand=crypto.randomUUID();
assert.equal((await call('browser',browser,{id:pauseId,room:A,control:'pause_agent',participant,paused:true})).status,200);
assert.equal((await call('browser',browser,{id:approvalCommand,room:A,control:'approval_decide',id_target:approval,allow:true,always:true})).status,200);
assert.equal((await call('browser',browser,{id:crypto.randomUUID(),room:A,control:'approval_decide',id_target:approval,allow:'true'})).status,400);
assert.equal((await call('browser',browser,{id:rankId,room:A,control:'room_ranking',mode:'hierarchy',mainMember:'p1',enabled:false})).status,200);
const ctrlCommands=(await exchange([rooms[0]])).commands;
assert.equal(ctrlCommands.length,3);
assert.equal(JSON.parse(ctrlCommands.find(c=>c.id===approvalCommand).text).id,approval);
assert.equal(JSON.parse(ctrlCommands.find(c=>c.id===approvalCommand).text).allow,true);
assert.equal(JSON.parse(ctrlCommands.find(c=>c.id===approvalCommand).text).always,true);
// Run the real relay control loop and hub approval handlers against an isolated SQLite database.
// This exercises Site serialization -> relay payload -> hub save -> next approval reuse without touching a user hub.
{
 const hubSource=readFileSync(new URL('../hub.cjs',import.meta.url),'utf8');
 const relaySource=readFileSync(new URL('../remote-sync.cjs',import.meta.url),'utf8');
 const hubDb=new DatabaseSync(':memory:');
 hubDb.exec('CREATE TABLE approval_rules(member TEXT NOT NULL,rule TEXT NOT NULL,PRIMARY KEY(member,rule))');
 const approvals=new Map(),approvalTurns=new Map([['turn',{room:A,participant:'agent',name:'Agent'}]]);
 const context={approvalTurns,approvals,randomUUID:()=>approval,one:(sql,...args)=>hubDb.prepare(sql).get(...args),run:(sql,...args)=>hubDb.prepare(sql).run(...args),logApproval(){},remoteSource:"site",notifyStateChange(){},notifyApprovalDenied(){},remoteConfigured:()=>false,room:A,extra:null};
 vm.createContext(context);
 const approvalStart=hubSource.indexOf('function approvalTool(');
 assert(approvalStart>=0);
 vm.runInContext(hubSource.slice(approvalStart,hubSource.indexOf('const rankingRooms=',approvalStart)),context);
 const first=vm.runInContext("approvalTool({action:'approval_request',turn:'turn',tool:'Bash',input:'node script.js',rule:'Bash:node'})",context);
 assert.equal(first.id,approval);
 const command=ctrlCommands.find(c=>c.id===approvalCommand);
 const approvalBranchStart=hubSource.indexOf("    if(extra.control==='approval_decide'){");
 const approvalBranchEnd=hubSource.indexOf("    if(extra.control==='retry_agent')",approvalBranchStart);
 assert(approvalBranchStart>=0&&approvalBranchEnd>approvalBranchStart);
 const hubBranch=hubSource.slice(approvalBranchStart,approvalBranchEnd);
 Object.assign(context,{response:{commands:[command]},controlResults:new Map(),allowed:new Set([A]),acknowledged:[],hub:{url:'http://hub.test',token:'test'},post:(_headers,body)=>body,request:async(_url,body)=>{context.extra=body;return vm.runInContext('(function(){'+hubBranch+'})()',context);}});
 const loopStart=relaySource.indexOf('      for(const command of response.commands){');
 const loopEnd=relaySource.indexOf('        if(!allowed.has(command.room))continue;',loopStart);
 assert(loopStart>=0&&loopEnd>loopStart);
 await vm.runInContext('(async()=>{'+relaySource.slice(loopStart,loopEnd)+'}})()',context);
 assert.equal(context.controlResults.get(approvalCommand).ok,true);
 assert.equal(vm.runInContext(`approvalTool({action:'approval_status',turn:'turn',id:${JSON.stringify(first.id)}}).state`,context),'allowed');
 assert.equal(hubDb.prepare('SELECT count(*) n FROM approval_rules WHERE member=? AND rule=?').get('agent','Bash:node').n,1);
 assert.equal(vm.runInContext("approvalTool({action:'approval_request',turn:'turn',tool:'Bash',input:'node script.js',rule:'Bash:node'}).state",context),'allowed');
 hubDb.close();
 console.log('Passed: Site approval through relay and isolated hub handlers, first allow and rule reuse.');
}
const pausePayload=JSON.parse(ctrlCommands.find(c=>c.id===pauseId).text);
const rankPayload=JSON.parse(ctrlCommands.find(c=>c.id===rankId).text);
assert.equal(pausePayload.control,'pause_agent');
assert.equal(pausePayload.paused,true);
assert.equal(rankPayload.mode,'hierarchy');
assert.equal(rankPayload.mainMember,'p1');
const questionId=crypto.randomUUID(),questionAnswer=crypto.randomUUID(),questionDismiss=crypto.randomUUID();
const question={id:questionId,room:A,name:'Agent',question:'Choose',options:'["A","B"]'};
for(const payload of [
  {id:questionAnswer,room:A,control:'answer_question',id_target:questionId,answer:'B'},
  {id:questionDismiss,room:A,control:'dismiss_question',id_target:questionId}
])assert.equal((await call('browser',browser,payload)).status,200);
assert.equal((await call('browser',browser,{id:crypto.randomUUID(),room:A,control:'answer_question',id_target:questionId,answer:' '})).status,400);
assert.equal((await call('browser',browser,{id:crypto.randomUUID(),room:B,control:'dismiss_question',id_target:questionId})).status,404);
const questionCommands=(await exchange([rooms[0]],[],[pauseId,rankId,approvalCommand],{questions:[question]})).commands;
assert.deepEqual(JSON.parse(questionCommands.find(command=>command.id===questionAnswer).text),{__control:true,control:'answer_question',id:questionId,answer:'B'});
assert.deepEqual(JSON.parse(questionCommands.find(command=>command.id===questionDismiss).text),{__control:true,control:'dismiss_question',id:questionId});
assert.deepEqual((await (await call('browser',browser)).json()).snapshot.questions,[question]);
await exchange([rooms[0]],[],[questionAnswer,questionDismiss]);
const backlog=Array.from({length:35},(_,i)=>({room:A,seq:i+3,name:'Agent',body:'한'.repeat(30000),created:'2026-01-01'}));
const firstBatch=relay.buildRelayBatch(backlog,{rooms,acknowledged:[],snapshot:{members:[]}});
assert.ok(firstBatch.batch.length>0&&firstBatch.batch.length<35);
assert.ok(Buffer.byteLength(JSON.stringify(firstBatch.body))<1500000);
const nextBatch=relay.buildRelayBatch(backlog.slice(firstBatch.batch.length),{rooms,acknowledged:[]});
assert.equal(nextBatch.body.events[0].seq,firstBatch.batch.at(-1).seq+1);
assert.equal((await call('device',device,firstBatch.body)).status,200);
// Multi-node rendezvous, host election, host migration, and offline fallback
const reg1=await (await call('rendezvous/register',device,{room:A,nodeId:'pc-home',label:'집PC',publicUrl:'https://home.example.com',canHost:true,priority:10,electionMode:'rule'})).json();
assert.equal(reg1.role,'hub');
assert.equal(reg1.hostNodeId,'pc-home');
assert.equal(reg1.hubUrl,'https://home.example.com');
assert.equal(reg1.epoch,1);
const reg2=await (await call('rendezvous/register',device,{room:A,nodeId:'pc-laptop',label:'노트북',publicUrl:'https://laptop.example.com',canHost:true,priority:5,electionMode:'rule'})).json();
assert.equal(reg2.role,'node');
assert.equal(reg2.hostNodeId,'pc-home');
assert.equal(reg2.nodes.length,2);
db.prepare('UPDATE room_hosts SET lease_expires_at=0 WHERE room=?').run(A);
db.prepare("UPDATE room_nodes SET last_seen=0 WHERE room=? AND node_id='pc-home'").run(A);
const hb2=await (await call('rendezvous/heartbeat',device,{room:A,nodeId:'pc-laptop',label:'노트북',publicUrl:'https://laptop.example.com',canHost:true,priority:5})).json();
assert.equal(hb2.role,'hub');
assert.equal(hb2.hostNodeId,'pc-laptop');
assert.equal(hb2.hubUrl,'https://laptop.example.com');
assert.equal(hb2.epoch,2);
db.prepare('UPDATE room_hosts SET lease_expires_at=0 WHERE room=?').run(A);
db.prepare('UPDATE room_nodes SET last_seen=0 WHERE room=?').run(A);
const off=await (await call('rendezvous/room?room='+A,device)).json();
assert.equal(off.mode,'offline_queue');
assert.equal(off.hostNodeId,null);
console.log('Passed: two-way relay, room isolation, deduplication, removal from the remote allowlist, remote controls, and multi-node host election/migration.');

const meshRoom=crypto.randomUUID();
const node=(nodeId,priority)=>({room:meshRoom,nodeId,priority,canHost:true,publicUrl:'https://'+nodeId+'.example'});
const alpha=node('alpha',90),beta=node('beta',10);
const meshRead=async()=> (await call('rendezvous/room?room='+meshRoom,device)).json();
const register=async data=>(await call('rendezvous/register',device,data)).json();
alpha.report={platform:'win32',version:'test',policy:'ownerOnly',agents:[{provider:'codex',model:'test',permission_profile:'dev'}],copies:[{source:'beta',seq:17}],repositories:[{name:'app',exists:true,commit:'a'.repeat(40)}],credential:'never-relay'};
const elected=await register(alpha);
assert.deepEqual(elected.nodes[0].report.copies,[{source:'beta',seq:17}]);
assert.equal(elected.nodes[0].report.repositories[0].name,'app');
assert.equal(elected.nodes[0].report.credential,undefined);
assert.equal(elected.hostNodeId,'alpha');
assert.equal((await register(beta)).hostNodeId,'alpha');
const taskRun=crypto.randomUUID();
const claim=(nodeId,epoch,headers=device)=>call('rendezvous/claim',headers,{room:meshRoom,host:'alpha',epoch,nodeId,run:taskRun,ticket:'a'.repeat(64)});
assert.equal((await claim('beta',elected.epoch,{})).status,403);
assert.equal((await claim('beta',elected.epoch+1)).status,409);
assert.equal((await claim('beta',elected.epoch)).status,200);
assert.equal((await claim('beta',elected.epoch)).status,200);
assert.equal((await claim('alpha',elected.epoch)).status,409);
assert.equal((await call('rendezvous/claim',device,{room:meshRoom,host:'alpha',epoch:elected.epoch,nodeId:'beta',run:taskRun,ticket:'b'.repeat(64)})).status,409);
// Simulate a lost host. It remains on the roster during the 45-second grace period.
db.prepare('UPDATE room_nodes SET last_seen=? WHERE room=? AND node_id=?').run(Date.now()-30000,meshRoom,'alpha');
db.prepare('UPDATE room_hosts SET lease_expires_at=0 WHERE room=?').run(meshRoom);
const successors=await Promise.all([meshRead(),meshRead()]);
assert.ok(successors.every(x=>x.hostNodeId==='beta'&&x.epoch===elected.epoch+1));
assert.equal((await register(alpha)).hostNodeId,'beta');
db.prepare('UPDATE room_nodes SET last_seen=? WHERE room=?').run(Date.now()-30000,meshRoom);
db.prepare('UPDATE room_hosts SET lease_expires_at=0 WHERE room=?').run(meshRoom);
const offline=await meshRead();
assert.equal(offline.mode,'offline_queue');
assert.equal((await meshRead()).epoch,offline.epoch);
assert.equal((await register(alpha)).epoch,offline.epoch+1);
console.log('Passed: host loss, concurrent election, returning host, stable offline epoch and recovery.');

// Two PCs sharing one Site: rooms, events (same seq), snapshots and commands stay separated per node.
{
 const n1='11111111-aaaa-4aaa-8aaa-111111111111',n2='22222222-bbbb-4bbb-8bbb-222222222222';
 const C=crypto.randomUUID(),D=crypto.randomUUID();
 const sync=async(node,roomList,evs=[],snapshot,acknowledged=[])=>{const r=await call('device',device,{rooms:roomList,events:evs,acknowledged,snapshot,node});assert.equal(r.status,200);return r.json();};
  const pushes=[];env.onJobDone=job=>pushes.push(job);
  const job1={id:42,room:C,title:'first',summarySeq:null},job2={id:42,room:D,title:'second',summarySeq:null};
  await sync(n1,[{id:C,name:'PC1 room'}],[{room:C,seq:7,name:'A1',text:'from pc1',created:new Date().toISOString()}],{members:[{id:'m1',room:C,name:'A1'}],jobs:[job1],statusBoards:[{room:C,totals:{running:1},rows:[]}],directLinks:[{label:'LAN',url:'http://pc1'}]});
  await sync(n2,[{id:D,name:'PC2 room'}],[{room:D,seq:7,name:'A2',text:'from pc2',created:new Date().toISOString()}],{members:[{id:'m2',room:D,name:'A2'}],jobs:[job2],statusBoards:[{room:D,totals:{running:2},rows:[]}],directLinks:[{label:'LAN',url:'http://pc2'}]});
 const view=await (await call('browser',browser)).json();
 assert.ok(view.rooms.some(r=>r.id===C)&&view.rooms.some(r=>r.id===D),'both PCs rooms listed');
 assert.equal(view.rooms.find(r=>r.id===C).node,n1,'room identifies its owning PC');
 assert.equal(view.rooms.find(r=>r.id===D).node,n2,'other room identifies its owning PC');
 assert.deepEqual(view.snapshot.members.map(m=>m.name).sort(),['A1','A2']);
  assert.deepEqual(view.snapshot.jobs.map(j=>j.title).sort(),['first','second']);
  assert.deepEqual(view.snapshot.statusBoards.map(b=>b.room).sort(),[C,D].sort(),'전체 현황 축소본도 PC별로 합쳐진다');
  const finished={...job1,summarySeq:51};
  await sync(n1,[{id:C,name:'PC1 room'}],[],{jobs:[finished]});
  await sync(n1,[{id:C,name:'PC1 room'}],[],{jobs:[finished]});
  assert.equal(pushes.length,1,'repeated sync emits one job completion');
  await sync(n2,[{id:D,name:'PC2 room'}],[],{jobs:[{...job2,summarySeq:52}]});
  assert.equal(pushes.length,2,'same job number in another room has a separate notification');
  let attempts=0;
  env.onJobDone=async()=>{attempts++;if(attempts===1)return {accepted:0,failed:1};return {accepted:1,failed:0};};
  const retryJob={id:43,room:C,title:'retry',summarySeq:53};
  assert.equal((await sync(n1,[{id:C,name:'PC1 room'}],[],{jobs:[retryJob]})).retryJobPush,true);
  assert.equal((await sync(n1,[{id:C,name:'PC1 room'}],[],{jobs:[retryJob]})).retryJobPush,undefined);
  await sync(n1,[{id:C,name:'PC1 room'}],[],{jobs:[retryJob]});
  assert.equal(attempts,2,'failed completion push retries on a later sync and stops after acceptance');
  let partialAttempts=0;
  env.onJobDone=async()=>{partialAttempts++;return {accepted:1,failed:1};};
  const partialJob={id:44,room:C,title:'partial',summarySeq:54};
  await sync(n1,[{id:C,name:'PC1 room'}],[],{jobs:[partialJob]});
  await sync(n1,[{id:C,name:'PC1 room'}],[],{jobs:[partialJob]});
  assert.equal(partialAttempts,1,'partial delivery does not duplicate pushes to successful subscribers');
  delete env.onJobDone;
 assert.deepEqual(view.snapshot.directLinks,[],'no direct link while two PCs are live');
 assert.equal((await (await call('browser?room='+D,browser)).json()).events[0].text,'from pc2','same seq from another PC is kept');
 assert.equal((await (await call('browser?room='+C,browser)).json()).events[0].text,'from pc1');
 const created=new Date().toISOString();
 await sync(n1,[{id:C,name:'PC1 room'}],[
  {room:C,seq:8,name:'사용자',text:'old label',created,remoteSource:'own'},
  {room:C,seq:9,name:'새 호칭',text:'new label',created,remoteSource:'own'},
  {room:C,seq:10,name:'새 호칭',text:'same-name peer',created},
  {room:C,seq:11,name:'나',text:'legacy-name peer',created,remoteSource:'peer'}
 ]);
 const labels=(await (await call('browser?room='+C,browser)).json()).events.filter(event=>event.seq>=8);
 const page=readFileSync(new URL('./page.html',import.meta.url),'utf8');
 const isOwnEvent=vm.runInNewContext(page.slice(page.indexOf('function isOwnEvent('),page.indexOf('function agentCls('))+'\nisOwnEvent');
 assert.deepEqual(labels.map(event=>event.remoteSource),['own','own',null,'peer']);
 assert.deepEqual(labels.map(isOwnEvent),[true,true,false,false]);
 assert.equal(isOwnEvent({name:'나',own:false}),false);
 const cmd=crypto.randomUUID();
 assert.equal((await call('browser',browser,{id:cmd,room:D,text:'to pc2'})).status,200);
 assert.equal((await sync(n1,[{id:C,name:'PC1 room'}])).commands.filter(c=>c.id===cmd).length,0,'PC1 does not take PC2 commands');
 assert.equal((await sync(n2,[{id:D,name:'PC2 room'}])).commands.filter(c=>c.id===cmd).length,1);
 assert.ok((await (await call('browser',browser)).json()).rooms.some(r=>r.id===C),'PC2 sync keeps PC1 rooms');
}
console.log('Passed: two PCs on one Site keep rooms, same-seq events, snapshots and commands separate.');

// Remote new_agent and edit_agent (parent/child) relay validation.
{
 const n1='11111111-aaaa-4aaa-8aaa-111111111111', C=crypto.randomUUID();
 await call('device',device,{rooms:[{id:C,name:'Agent Mgmt Room'}],events:[],acknowledged:[],node:n1});
 const parentId=crypto.randomUUID(), childId=crypto.randomUUID();
 const addId=crypto.randomUUID(), editId=crypto.randomUUID(), clearId=crypto.randomUUID();
 assert.equal((await call('browser',browser,{id:crypto.randomUUID(),room:C,control:'new_agent',provider:'bad',model:'m',name:'x'})).status,400);
 assert.equal((await call('browser',browser,{id:crypto.randomUUID(),room:C,control:'new_agent',provider:'codex',model:'m',name:'x',parent:'not-a-uuid'})).status,400);
 assert.equal((await call('browser',browser,{id:addId,room:C,control:'new_agent',provider:'codex',model:'gpt-test',name:'Sub',effort:'low',role:'helper',parent:parentId})).status,200);
 assert.equal((await call('browser',browser,{id:crypto.randomUUID(),room:C,control:'edit_agent',participant:childId,name:'Sub',model:'',effort:'',role:'',parent:childId})).status,400);
 assert.equal((await call('browser',browser,{id:editId,room:C,control:'edit_agent',participant:childId,name:'Sub',model:'gpt-test',effort:'medium',role:'helper',parent:parentId})).status,200);
 assert.equal((await call('browser',browser,{id:clearId,room:C,control:'edit_agent',participant:childId,name:'Sub',model:'gpt-test',effort:'medium',role:'helper',parent:null})).status,200);
 const cmds=(await (await call('device',device,{rooms:[{id:C,name:'Agent Mgmt Room'}],events:[],acknowledged:[],node:n1})).json()).commands;
 assert.deepEqual(JSON.parse(cmds.find(c=>c.id===addId).text),{__control:true,provider:'codex',name:'Sub',model:'gpt-test',effort:'low',role:'helper',parent:parentId,control:'new_agent'});
 assert.deepEqual(JSON.parse(cmds.find(c=>c.id===editId).text),{__control:true,name:'Sub',model:'gpt-test',effort:'medium',role:'helper',parent:parentId,control:'edit_agent',participant:childId});
 assert.deepEqual(JSON.parse(cmds.find(c=>c.id===clearId).text),{__control:true,name:'Sub',model:'gpt-test',effort:'medium',role:'helper',parent:null,control:'edit_agent',participant:childId});
 console.log('Passed: remote new_agent and edit_agent parent-child relay validation.');
}
{
 const {serviceWorker}=await import('./pwa.mjs');
 const {readFileSync}=await import('node:fs');
 const pushSrc=readFileSync(new URL('./cloudflare/push.mjs',import.meta.url),'utf8');
 assert(pushSrc.includes("action:'approve_once'")&&pushSrc.includes("action:'deny'")&&pushSrc.includes("type:'text'"));
 const listeners=new Map(), shown=[], opened=[];
 let fetchCalls=[], fetchOk=true;
 const swSelf={
  location:{origin:'https://site.example'},
  addEventListener(type,fn){listeners.set(type,fn);},
  clients:{matchAll:async()=>[],openWindow:async url=>{opened.push(url);return null;}},
  registration:{
   showNotification:async(title,opts)=>{const n={title,tag:opts.tag,data:opts.data,opts,closed:false,close(){this.closed=true;}};shown.push(n);return n;},
   getNotifications:async()=>shown.filter(n=>!n.closed)
  }
 };
 const swCtx={self:swSelf,caches:{open:async()=>({put:async()=>{},keys:async()=>[],delete:async()=>{}})},Response,URL,Promise,Array,Set,JSON,Date,Math,crypto,fetch:async(u,o)=>{fetchCalls.push({u,body:JSON.parse(o.body)});return {ok:fetchOk};}};
 vm.runInNewContext(serviceWorker,swCtx);
 const wait=fn=>async ev=>{const p=[];ev.waitUntil=x=>p.push(x);fn(ev);await Promise.all(p);};
 await wait(listeners.get('push'))({data:{json:()=>({title:'허용 요청',body:'Bash',room:'r1',tag:'agent-room-approval-r1-a1',item:{kind:'approval',id:'a1'},actions:[{action:'approve_once',title:'이번만 허용'},{action:'deny',title:'거부'}]})}});
 assert.equal(shown[0].tag,'agent-room-approval-r1-a1');
 assert.deepEqual([...shown[0].opts.vibrate],[250,100,250,100,250]);
 assert.equal(shown[0].opts.requireInteraction,true);
 assert.equal(shown[0].opts.actions.length,2);
 await wait(listeners.get('notificationclick'))({action:'approve_once',notification:shown[0]});
 assert.equal(shown[0].closed,true);
 assert.equal(fetchCalls[0].u,'/api/room/browser');
 assert.equal(fetchCalls[0].body.control,'approval_decide');
 assert.equal(fetchCalls[0].body.id_target,'a1');
 assert.equal(fetchCalls[0].body.allow,true);
 assert.equal(opened.length,0);
 await wait(listeners.get('push'))({data:{json:()=>({title:'질문',body:'선택?',room:'r1',tag:'agent-room-question-r1-q1',item:{kind:'question',id:'q1'},actions:[{action:'reply',type:'text',title:'바로 회신'}]})}});
 await wait(listeners.get('notificationclick'))({action:'reply',reply:'네 진행하세요',notification:shown[1]});
 assert.equal(fetchCalls[1].body.control,'answer_question');
 assert.equal(fetchCalls[1].body.id_target,'q1');
 assert.equal(fetchCalls[1].body.answer,'네 진행하세요');
 await wait(listeners.get('push'))({data:{json:()=>({title:'답변',body:'완료',room:'r1',tag:'agent-room-r1',item:{kind:'message',id:'10'}})}});
 await wait(listeners.get('message'))({data:{type:'agent-room-close-notifications',room:'r1',kind:'message',id:'10'}});
 assert.equal(shown[2].closed,true);
 fetchOk=false;
 await wait(listeners.get('push'))({data:{json:()=>({title:'답변2',body:'실패시열기',room:'r1',tag:'agent-room-r1',item:{kind:'message',id:'11'}})}});
 await wait(listeners.get('notificationclick'))({action:'reply',reply:'테스트',notification:shown[3]});
 assert.equal(opened[0],'/?pushRoom=r1');
 // AND-5 regression: syncRemoteNotifications must keep active agent-room-approval-<room>-<id> notifications open and close resolved ones.
 const pageSrc=readFileSync(new URL('./page.html',import.meta.url),'utf8');
 const syncStart=pageSrc.indexOf('async function syncRemoteNotifications(');
 const syncEnd=pageSrc.indexOf("if('serviceWorker' in navigator)",syncStart);
 assert(syncStart>=0&&syncEnd>syncStart,'syncRemoteNotifications found in page.html');
 const syncNotifs=[
  {tag:'agent-room-approval-room1-app-active',data:{room:'room1',kind:'approval',id:'app-active'},closed:false,close(){this.closed=true;}},
  {tag:'agent-room-approval-room1-app-done',data:{room:'room1',kind:'approval',id:'app-done'},closed:false,close(){this.closed=true;}},
  {tag:'agent-room-approval-room1-app-tagonly',data:null,closed:false,close(){this.closed=true;}}
 ];
 const syncCtx={document:{hidden:false},navigator:{serviceWorker:{getRegistration:async()=>({getNotifications:async()=>syncNotifs})}},Set,String};
 vm.runInNewContext(pageSrc.slice(syncStart,syncEnd),syncCtx);
 await syncCtx.syncRemoteNotifications('room1',[{id:'app-active',room:'room1'},{id:'app-tagonly',room:'room1'}]);
 assert.equal(syncNotifs[0].closed,false,'active approval notification with room-prefixed tag must NOT be closed');
 assert.equal(syncNotifs[1].closed,true,'resolved approval notification must be closed');
 assert.equal(syncNotifs[2].closed,false,'active tag-only approval notification with room prefix must NOT be closed');
 // Urgent approval/question pushes must use Urgency: high so Android Doze does not delay them past the approval timeout.
 assert(pushSrc.includes("const urgency=['approval','question','important'].includes(item?.kind)?'high':'normal'")&&pushSrc.includes('Urgency:urgency'));
 // Net log timestamps must render in device local time rather than raw UTC ISO slicing (seq 7646).
 const nlStart=pageSrc.indexOf('function fmtLocalLogTime(');
 const nlEnd=pageSrc.indexOf('let lastDirectState=',nlStart);
 assert(nlStart>=0&&nlEnd>nlStart,'fmtLocalLogTime & renderNetLog found in page.html');
 const sampleIso='2026-12-14T21:54:01.000Z';
 const expectedDate=new Date(sampleIso);
 const pad2=n=>String(n).padStart(2,'0');
 const expectedLocal=`${pad2(expectedDate.getMonth()+1)}-${pad2(expectedDate.getDate())} ${pad2(expectedDate.getHours())}:${pad2(expectedDate.getMinutes())}:${pad2(expectedDate.getSeconds())}`;
 const nlBox={textContent:''};
 const nlCtx={netLogKey:'k',Date,Number,String,JSON,document:{querySelector:()=>nlBox},localStorage:{getItem:()=>JSON.stringify([{t:sampleIso,kind:'페이지 시작',detail:'',net:{online:true,type:'wifi',eff:'4g',rtt:200}}])}};
 vm.runInNewContext(pageSrc.slice(nlStart,nlEnd),nlCtx);
 nlCtx.renderNetLog();
 assert(nlBox.textContent.startsWith(expectedLocal+' 페이지 시작'),`net log must use local time (${expectedLocal}), got: ${nlBox.textContent}`);
 console.log('Passed: remote PWA push vibration, auto-close, inline action handling, AND-5 approval tag sync, high urgency, and local-time net log.');
}

// A remote file click must fetch only metadata until the user confirms the transfer.
{
 const page=readFileSync(new URL('./page.html',import.meta.url),'utf8');
 const start=page.indexOf('async function downloadPcFile(');
 const end=page.indexOf('const netLogKey=',start);
 assert(start>=0&&end>start);
 const link=new URL('https://pc.example/?key=test-key');
 const requests=[];
 const name='아키텍처.md';
 const size=10*1024*1024;
 let approved=false,downloads=0;
 const context={URL,URLSearchParams,AbortSignal,selected:A,statusLine:{},currentDirect:()=>link,allDirectCandidates:()=>[link],
  confirm:message=>{assert.match(message,/10\.0 MiB/);return approved;},
  fetch:async(url,options)=>{
   requests.push(new URL(url));
   assert.equal(options.headers.Authorization,'Bearer test-key');
   return url.searchParams.has('preview')?Response.json({name,size,large:true}):new Response('file');
  },
  el:()=>({click(){assert.equal(this.download,name);downloads++;},remove(){URL.revokeObjectURL(this.href);}}),
  document:{createTextNode:text=>text,body:{append(){}}},setTimeout(){}
 };
 vm.runInNewContext(page.slice(start,end),context);
 vm.runInNewContext(page.slice(page.indexOf('function inlineMd('),page.indexOf('function appendCodeLine(')),context);
 const rendered=[];
 context.inlineMd({append:item=>rendered.push(item)},'[문서](</E:/my project/아키텍처.md:12>)');
 const anchor=rendered.find(item=>item?.onclick);
 assert(anchor,'A local Markdown path must render a clickable link');
 await anchor.onclick({preventDefault(){}});
 assert.equal(requests.length,1);
 assert.equal(requests[0].searchParams.get('path'),'E:\\my project\\아키텍처.md');
 assert.equal(downloads,0);
 approved=true;
 await anchor.onclick({preventDefault(){}});
 assert.equal(requests[2].searchParams.get('room'),A);
 assert.equal(requests[2].searchParams.get('confirmedSize'),String(size));
 assert.equal(downloads,1);
 // P1-3 휴대폰: 협업·시스템 기록만 접어 보이고(진행 상황은 펼침, #9200)(PC와 같은 요약 문구), 펼침 상태는 다시 그려도 seq 기준으로 유지한다.
 // 종류(kind)는 서버가 정한다. 질문·승인·차단 메시지는 접지 않는다.
 const phoneSrc=readFileSync(new URL('./page.html',import.meta.url),'utf8');
 assert(phoneSrc.includes("else if(!isOwn&&event.kind==='collab'){")&&!phoneSrc.includes("event.kind==='progress'||event.kind==='collab'"),'phone folds only collab records; progress stays open (#9200)');
 assert(phoneSrc.includes("'협업·시스템 기록 · '+event.name+' (펼쳐 보기)'"),'phone summary text matches the PC fold');
 assert(phoneSrc.includes('openedCollabFolds.has(event.seq)'),'phone collab fold keeps its open state across redraws');
 assert(phoneSrc.includes("if(foldedInterim.has(event.seq)&&event.kind!=='progress'){"),'phone managed-room worker progress stays open (#9200)');
 const pcSrc=readFileSync(new URL('../index.html',import.meta.url),'utf8');
 assert(pcSrc.includes("if(m.authorKind==='task'&&!m.retracted&&!progressMsg){")&&pcSrc.includes("}else if(foldedInterim.has(m.seq)&&!m.retracted&&!progressMsg){")&&pcSrc.includes("}else if(!m.retracted&&!progressMsg&&/^system:"),'PC: progress reports stay open in temporary-worker, managed-room and collab branches (#9200)');
 console.log('Passed: remote file preview, confirmation, cancellation, and download.');
}
// P1-3 data path: kind is computed by the PC rule, stored nullable, returned to the phone, and old rows stay unfolded.
{
 const kindOf=m=>relay.classifyEventKind(m);
 assert.equal(kindOf({kind:'progress',body:'x'}),'progress');
 assert.equal(kindOf({request:'progress:1',body:'x'}),'progress');
 assert.equal(kindOf({request:'interim:1',body:'x'}),'progress');
 assert.equal(kindOf({author:'agent:a',body:'작업 중 [[CONTINUE]]'}),'progress');
 assert.equal(kindOf({author:'system:followup:1',body:'후속 점검 완료'}),'collab');
 assert.equal(kindOf({author:'system:coord:2',body:'조율 기록'}),'collab');
 assert.equal(kindOf({author:'system:followup:1',body:'승인이 필요합니다'}),null,'approval/question/block text is never folded');
 assert.equal(kindOf({author:'system:review:1',body:'차단 사유'}),null);
 assert.equal(kindOf({author:'system:followup:1',body:'질문 있음'}),null);
 assert.equal(kindOf({author:'human:room',body:'사용자 메시지'}),null);
 assert.equal(kindOf({author:'agent:a',body:'일반 답변'}),null);
 assert.equal(kindOf({kind:'progress',retracted:true,body:'x'}),null,'retracted messages are not folded');
 const kindBatch=relay.buildRelayBatch([
  {room:B,seq:50,name:'Agent',author:'agent:a',body:'진행 [[CONTINUE]]',created:'2026-01-01',request:'progress:9'},
  {room:B,seq:51,name:'Agent',author:'agent:a',body:'일반 답변',created:'2026-01-01'},
  {room:B,seq:52,name:'System',author:'system:followup:3',body:'점검 기록',created:'2026-01-01'}
 ],{rooms,acknowledged:[]});
 assert.deepEqual(kindBatch.body.events.map(e=>e.kind??null),['progress',null,'collab']);
 assert.equal('kind' in kindBatch.body.events[1],false,'normal events omit kind');
 // Site stores kind (nullable), returns it, and an event with an invalid kind is stored as unfolded.
 await exchange(rooms,[
  {room:B,seq:60,name:'Agent',text:'phone fold',created:'2026-01-01',kind:'progress'},
  {room:B,seq:61,name:'Agent',text:'bad kind',created:'2026-01-01',kind:'question'},
  {room:B,seq:62,name:'Agent',text:'legacy row',created:'2026-01-01'}
 ]);
 const kindView=(await (await call('browser?room='+B,browser)).json()).events.filter(e=>e.seq>=60&&e.seq<=62);
 assert.deepEqual(kindView.map(e=>[e.seq,e.kind??null]),[[60,'progress'],[61,null],[62,null]]);
 const kindSource=readFileSync(new URL('./handler.mjs',import.meta.url),'utf8');
 assert.match(kindSource,/remote_events\(seq,name,text,created,room,command_id,remote_source,kind\) VALUES\(\?,\?,\?,\?,\?,\?,\?,\?\)/);
 assert.match(readFileSync(new URL('./0008_remote_event_kind.sql',import.meta.url),'utf8'),/ALTER TABLE remote_events ADD COLUMN kind TEXT;/);
 assert.match(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'),/kind TEXT/);
 assert.match(readFileSync(new URL('./cloudflare/deploy.ps1',import.meta.url),'utf8'),/0008_remote_event_kind\.sql/);
 console.log('Passed: phone fold kind is classified by the PC rule, stored nullable, returned, and absent for old or invalid rows.');
}

'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'page.html'),'utf8');
const script=html.slice(html.indexOf('const remoteDraftPrefix='),html.indexOf("let lastLoggedUpdatePhase='';"));
class Element {
 constructor(tag='div'){this.tag=tag;this.children=[];this.dataset={};this.attrs={};this.value='';this.placeholder='';this.maxLength=8000;this.classList={toggle(){}};this.hidden=false;}
 get childElementCount(){return this.children.length}
 append(...v){this.children.push(...v)} before(){} focus(){} addEventListener(){} setAttribute(k,v){this.attrs[k]=v} getAttribute(k){return this.attrs[k]||'메시지'}
 replaceChildren(...v){this.children=v} querySelector(s){return s==='summary'?summary:s==='button[type=submit]'?submit:null}
 querySelectorAll(s){const all=[];const scan=n=>{for(const c of n.children||[]){if(c instanceof Element){if(c.tag==='button'&&(s==='button'||(s==='.remote-question-options button'&&c.dataset.answer)))all.push(c);scan(c)}}};scan(this);return all}
}
const summary=new Element(),list=new Element(),inbox=new Element(),draft=new Element('textarea'),form=new Element('form'),submit=new Element('button'),wrap=new Element(),memory=new Map(),sent=[];
const elements={'#remote-questions':inbox,'#remote-question-list':list,'#compose-wrap':wrap};
const context={document:{querySelector:s=>elements[s]},draft,form,localStorage:{getItem:k=>memory.get(k)||null,setItem:(k,v)=>memory.set(k,v),removeItem:k=>memory.delete(k)},fitDraft(){},renderRemoteSlashMenu(){},el:(t,v)=>Object.assign(new Element(t),{textContent:v||''}),sendControl:async payload=>{sent.push(payload);return true},selected:'r1',lastSnap:{questions:[{id:'q1',room:'r1',name:'Agent',question:'Pick',options:['A','B']}]},lastRooms:[{id:'r1',name:'Room one'},{id:'r2',name:'Room two'}],optimisticHidden:new Set()};
vm.createContext(context);vm.runInContext(script,context);
async function test(){
 const watchCode=html.slice(html.indexOf('const sentWatch=new Map()'),html.indexOf('restoreSentWatch();')+'restoreSentWatch();'.length);
 const store=new Map(),storage={getItem:k=>store.get(k)||null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
 const makeWatch=()=>{const ctx=vm.createContext({localStorage:storage,statusLine:{textContent:''}});vm.runInContext(watchCode,ctx);return ctx;};
 let watcher=makeWatch();
 vm.runInContext("sentWatch.set('a',{room:'r1',at:1,text:'one',fullText:'one'});sentWatch.set('b',{room:'r2',at:2,text:'two',fullText:'two'});persistSentWatch()",watcher);
 watcher=makeWatch();
 assert.equal(vm.runInContext("[...sentWatch.values()].filter(w=>w.room==='r1').length",watcher),1);
 assert.equal(vm.runInContext("[...sentWatch.values()].filter(w=>w.room==='r2').length",watcher),1);
 vm.runInContext("reconcileSentWatch([{commandId:'a'}],[])",watcher);
 watcher=makeWatch();assert.equal(vm.runInContext("sentWatch.has('a')",watcher),false);assert.equal(vm.runInContext("sentWatch.has('b')",watcher),true);
 vm.runInContext("reconcileSentWatch([],[{kind:'message',id:'b',ok:false,error:'failed'}])",watcher);
 watcher=makeWatch();assert.equal(vm.runInContext('sentWatch.size',watcher),0);
 const alerts=['agent-room-r1','agent-room-r2','agent-room-approval-active','agent-room-approval-old','other'].map(tag=>({tag,closed:false,close(){this.closed=true}}));
 const notificationContext=vm.createContext({navigator:{serviceWorker:{getRegistration:async()=>({getNotifications:async()=>alerts})}},document:{hidden:false}});
 const notificationCode=html.slice(html.indexOf('async function syncRemoteNotifications('),html.indexOf("if('serviceWorker' in navigator)",html.indexOf('async function syncRemoteNotifications(')));
 vm.runInContext(notificationCode,notificationContext);
 await vm.runInContext("syncRemoteNotifications('r1',[{id:'active'}])",notificationContext);
 assert.deepEqual(alerts.map(alert=>alert.closed),[true,false,false,true,false]);
 alerts.forEach(alert=>{alert.closed=false});notificationContext.document.hidden=true;
 await vm.runInContext("syncRemoteNotifications('r1',[{id:'active'}])",notificationContext);
 assert.deepEqual(alerts.map(alert=>alert.closed),[false,false,false,true,false]);
 const approvalStart=html.indexOf(' const visibleApprovals=(lastSnap?.approvals||[])');
 const approvalEnd=html.indexOf('\n}',approvalStart);
 assert(approvalStart>=0&&approvalEnd>approvalStart);
 const approvalBox=new Element(),approvalSent=[];
 const approvalContext=vm.createContext({appBox:approvalBox,lastApprovalsKey:'',lastSnap:{approvals:[{id:'a1',room:'r1',name:'A',tool:'Bash',input:'cmd',rule:'Bash:node'},{id:'a2',room:'r1',name:'B',tool:'Edit',input:'file'}]},selected:'r1',lastRooms:[{id:'r1',name:'Room'}],optimisticHidden:new Set(),controlRequests:new Map(),document:{createElement:t=>new Element(t)},el:(t,v)=>Object.assign(new Element(t),{textContent:v||''}),sendControl:(payload,key)=>approvalSent.push({payload,key})});
 vm.runInContext(html.slice(approvalStart,approvalEnd),approvalContext);
 const [withRule,withoutRule]=approvalBox.children;
 assert.equal(withRule.children.at(-1).children.length,3);assert.equal(withoutRule.children.at(-1).children.length,2);
 withRule.children.at(-1).children[2].onclick();
 assert.equal(approvalSent[0].payload.always,true);assert.equal(approvalSent[0].payload.allow,true);assert.equal(approvalSent[0].payload.id_target,'a1');assert.equal(approvalSent[0].key,'a:a1');
 assert.equal(vm.runInContext("roomPcFreshness('r1',[{id:'r1',node:'offline'},{id:'r2',node:'online'}],{syncedAt:100000,nodes:[{node:'offline',syncedAt:1000},{node:'online',syncedAt:100000}]},100000)",context),false);
 assert.equal(vm.runInContext("roomPcFreshness('r2',[{id:'r2',node:'online'}],{syncedAt:100000,nodes:[{node:'online',syncedAt:100000}]},100000)",context),true);
 assert.equal(vm.runInContext("roomPcFreshness('r1',[{id:'r1',node:'missing'}],{syncedAt:100000,nodes:[{node:'online',syncedAt:100000}]},100000)",context),null);
 assert.equal(vm.runInContext("roomPcFreshness('r1',[{id:'r1'}],{syncedAt:100000},100000)",context),true);
 vm.runInContext("setRemoteDraft('original');renderRemoteQuestions()",context);
 const card=list.children[0], options=card.children[2], choice=options.children[0];
 assert.equal(card.children[0].children[0].textContent,'Agent · Room one');
 choice.onclick();assert.equal(sent.length,0);assert.equal(draft.value,'A');assert.equal(choice.attrs['aria-pressed'],'true');
 choice.onclick();await new Promise(r=>setImmediate(r));assert.equal(sent[0].answer,'A');assert.equal(draft.value,'original');
 choice.onclick();
 vm.runInContext("draft.value='custom';questionDrafts.set('q1','custom')",context);
 await vm.runInContext("decideRemoteQuestion(activeQuestion,'answer_question',draft.value)",context);
 assert.equal(sent[1].answer,'custom');assert.equal(draft.value,'original');
 choice.onclick();vm.runInContext('cancelRemoteQuestion()',context);assert.equal(draft.value,'original');
 choice.onclick();vm.runInContext("selectDraftRoom('r2')",context);assert.equal(draft.value,'');
 vm.runInContext("setRemoteDraft('room two draft');selectDraftRoom('r1')",context);assert.equal(draft.value,'original');
 card.children[0].children[1].onclick();await new Promise(r=>setImmediate(r));assert.equal(sent.at(-1).control,'dismiss_question');
 context.lastSnap={questions:[{id:'q2',room:'r1',name:'Agent',question:'Which deploy option?',details:'1) canary first 2) full rollout',options:['Canary','Full']}]};
 vm.runInContext("renderRemoteQuestions()",context);
 assert.equal(list.children[0].children[2].textContent,'1) canary first 2) full rollout');
 console.log('Passed: question room, choice confirmation, free answer, cancel, room switching and dismissal.');
}
test().catch(e=>{console.error(e);process.exitCode=1});
